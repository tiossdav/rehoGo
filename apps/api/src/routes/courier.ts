import { type CourierSettings, MoneyError, PARCEL_SIZES, type ParcelSize } from '@logistics/domain';
import { Router } from 'express';
import { currentUser, requireUser } from '../auth/middleware.ts';
import { normalisePhone } from '../auth/phone.ts';
import type { AuthDeps } from '../auth/service.ts';
import type { Distance } from '../courier/distance.ts';
import * as courier from '../courier/service.ts';
import type { FileStore } from '../files.ts';
import { body, HttpError } from '../http.ts';
import { place, text } from '../input.ts';
import type { OpayClient } from '../payments/opay.ts';
import { ADMIN_ROLES, col, type JobDoc } from '../schema.ts';

const publicOrder = (j: JobDoc) => ({
  id: j._id, status: j.status, pickup: j.pickup, dropoff: j.dropoff, size: j.size, distanceKm: j.distanceKm,
  price: j.price, receiver: j.receiver, description: j.description, history: j.history.map(({ status, at }) => ({ status, at })),
  createdAt: j.createdAt,
});

export function courierRoutes(deps: AuthDeps, distance: Distance, files: FileStore, opay?: OpayClient) {
  const r = Router();
  const d = deps.d;
  const signedIn = requireUser(deps);
  const cd = { d, distance, now: deps.now };
  const id = (req: { params: Record<string, unknown> }) => String(req.params.id);

  r.post('/courier/quotes', signedIn, async (req, res) => {
    const b = body(req);
    if (!PARCEL_SIZES.includes(b.size as ParcelSize)) throw new HttpError(400, 'invalid_size');
    const q = await courier.createQuote(cd, {
      customerId: currentUser(res)._id, size: b.size as ParcelSize,
      pickup: place(b.pickup, 'pickup'), dropoff: place(b.dropoff, 'dropoff'),
    });
    res.status(201).json({ quoteId: q._id, distanceKm: q.distanceKm, price: q.price, expiresAt: q.expiresAt });
  });

  r.post('/courier/orders', signedIn, async (req, res) => {
    const b = body(req);
    const receiver = body({ body: b.receiver });
    const phone = normalisePhone(receiver.phone);
    if (!phone) throw new HttpError(400, 'invalid_receiver_phone');
    if (b.noProhibitedItems !== true) throw new HttpError(400, 'confirm_no_prohibited_items');
    const job = await courier.createOrder(cd, {
      customerId: currentUser(res)._id,
      quoteId: text(b.quoteId, 'invalid_quote', 1, 60),
      receiver: { name: text(receiver.name, 'invalid_receiver_name', 2, 80), phone },
      description: text(b.description, 'invalid_description', 2, 300),
    });
    res.status(201).json(publicOrder(job));
  });

  r.get('/courier/orders', signedIn, async (_req, res) => {
    const jobs = await col(d.db).jobs.find({ customerId: currentUser(res)._id }).sort({ createdAt: -1 }).limit(50).toArray();
    res.json({ orders: jobs.map(publicOrder) });
  });

  r.get('/courier/orders/:id', signedIn, async (req, res) => {
    const job = await courier.findOrder(d, currentUser(res)._id, id(req));
    const live = ['assigned', 'at_pickup', 'picked_up', 'at_dropoff'].includes(job.status);
    const p = job.partnerId ? await col(d.db).partners.findOne({ _id: job.partnerId }) : null;
    res.json({
      ...publicOrder(job),
      rider: p && {
        name: p.fullName, vehicle: p.vehicle,
        location: live ? (p.location ?? null) : null, locationAt: live ? (p.locationAt ?? null) : null,
      },
      deliveryCode: live ? (job.deliveryCode ?? null) : null,
      proof: { pickupPhotoId: job.pickupPhotoId ?? null, deliveryPhotoId: job.deliveryPhotoId ?? null },
    });
  });

  r.get('/courier/orders/:id/proof/:fileId', signedIn, async (req, res) => {
    const job = await courier.findOrder(d, currentUser(res)._id, id(req));
    const fileId = String(req.params.fileId);
    if (fileId !== job.pickupPhotoId && fileId !== job.deliveryPhotoId) throw new HttpError(404, 'not_found');
    const file = await files.read(fileId);
    res.type(file.type).set('Cache-Control', 'private, no-store').send(file.data);
  });

  r.post('/courier/orders/:id/search-again', signedIn, async (req, res) => {
    const customerId = currentUser(res)._id;
    const result = await col(d.db).jobs.updateOne(
      { _id: id(req), customerId, status: 'no_partner' },
      { $set: { status: 'matching' }, $push: { history: { status: 'matching', at: deps.now?.() ?? new Date(), actor: customerId } } },
    );
    if (!result.matchedCount) throw new HttpError(409, 'not_waiting_for_a_rider');
    res.json(publicOrder(await courier.findOrder(d, customerId, id(req))));
  });

  r.post('/courier/orders/:id/pay', signedIn, async (req, res) => {
    const { method } = body(req);
    const customerId = currentUser(res)._id;
    if (method === 'wallet') {
      res.json({ order: publicOrder(await courier.payFromWallet(d, customerId, id(req))) });
      return;
    }
    if (method !== 'checkout' && method !== 'transfer') throw new HttpError(400, 'invalid_method');
    if (!opay) throw new HttpError(503, 'payments_not_configured');
    const p = await courier.payWithOpay(d, opay, { customerId, jobId: id(req), method });
    res.status(201).json({
      payment: { reference: p._id, status: p.status, amountKobo: p.amountKobo, cashierUrl: p.cashierUrl, transfer: p.transfer ?? null },
    });
  });

  r.post('/courier/orders/:id/cancel', signedIn, async (req, res) => {
    res.json(publicOrder(await courier.cancelOrder(d, currentUser(res)._id, id(req))));
  });

  r.get('/admin/settings/courier-pricing', requireUser(deps, ...ADMIN_ROLES), async (_req, res) => {
    res.json({ pricing: await courier.getPricing(d) });
  });

  // PRD proposal P19: only a Super admin changes prices.
  r.put('/admin/settings/courier-pricing', requireUser(deps, 'admin_super'), async (req, res) => {
    try {
      await courier.setPricing(d, body(req) as unknown as CourierSettings, { id: currentUser(res)._id, role: 'admin_super' });
    } catch (err) {
      if (err instanceof MoneyError || err instanceof TypeError) throw new HttpError(400, 'invalid_pricing');
      throw err;
    }
    res.json({ pricing: await courier.getPricing(d) });
  });

  return r;
}
