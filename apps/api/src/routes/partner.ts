import express, { Router } from 'express';
import { currentUser, requireUser } from '../auth/middleware.ts';
import { normalisePhone } from '../auth/phone.ts';
import type { AuthDeps } from '../auth/service.ts';
import { inLagos } from '../courier/distance.ts';
import type { FileStore } from '../files.ts';
import { body, HttpError } from '../http.ts';
import { balanceOf, partnerAccounts } from '../ledger/accounts.ts';
import * as jobs from '../partner/jobs.ts';
import { getRiderShareBps, setRiderShareBps } from '../partner/settings.ts';
import { shopperView } from './shopping.ts';
import { ADMIN_ROLES, col, type JobDoc, type PartnerDoc } from '../schema.ts';

function text(value: unknown, code: string, min: number, max: number): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length < min || s.length > max) throw new HttpError(400, code);
  return s;
}

function lagosPoint(b: Record<string, unknown>) {
  const { lat, lng } = b;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !inLagos({ lat, lng })) throw new HttpError(400, 'invalid_location');
  return { lat, lng };
}

// What the rider needs for this job and no more: no phone numbers, never the delivery code.
const riderView = (j: JobDoc) => ({
  id: j._id, status: j.status, pickup: j.pickup, dropoff: j.dropoff, size: j.size, distanceKm: j.distanceKm,
  receiverName: j.receiver.name, description: j.description, earningKobo: j.partnerEarningKobo,
});

const applicationView = (p: PartnerDoc) => ({ status: p.status, rejectionReason: p.rejectionReason, online: p.online });

export function partnerRoutes(deps: AuthDeps, files: FileStore) {
  const r = Router();
  const d = deps.d;
  const c = () => col(d.db);
  const signedIn = requireUser(deps);
  const rider = requireUser(deps, 'rider');
  // Availability, offers and earnings work the same for riders and shoppers.
  const partner = requireUser(deps, 'rider', 'shopper');
  const now = () => deps.now?.() ?? new Date();
  const me = (res: express.Response) => currentUser(res)._id;

  r.post('/files', signedIn, express.raw({ type: ['image/jpeg', 'image/png'], limit: '5mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new HttpError(415, 'only_jpeg_or_png');
    res.status(201).json({ fileId: await files.save(me(res), req.body) });
  });

  r.get('/partner/application', signedIn, async (_req, res) => {
    const p = await c().partners.findOne({ _id: me(res) });
    res.json(p ? applicationView(p) : { status: 'not_started' });
  });

  r.put('/partner/application', signedIn, async (req, res) => {
    const b = body(req);
    const role = b.role ?? 'rider';
    if (role !== 'rider' && role !== 'shopper') throw new HttpError(400, 'invalid_role');
    const g = body({ body: b.guarantor });
    // Shoppers without a vehicle skip vehicle papers (PRD P4).
    const hasVehicle = role === 'rider' || b.vehicle !== undefined;
    const v = hasVehicle ? body({ body: b.vehicle }) : null;
    const bank = body({ body: b.bank });
    const guarantorPhone = normalisePhone(g.phone);
    const accountNumber = text(bank.accountNumber, 'invalid_account_number', 10, 10);
    if (!guarantorPhone || guarantorPhone === currentUser(res).phone) throw new HttpError(400, 'invalid_guarantor_phone');
    if (!/^\d{10}$/.test(accountNumber)) throw new HttpError(400, 'invalid_account_number');
    const idDocumentFileId = text(b.idDocumentFileId, 'invalid_id_document', 1, 60);
    const vehiclePapersFileId = hasVehicle ? text(b.vehiclePapersFileId, 'invalid_vehicle_papers', 1, 60) : null;
    await files.assertOwned(idDocumentFileId, me(res));
    if (vehiclePapersFileId) await files.assertOwned(vehiclePapersFileId, me(res));

    const existing = await c().partners.findOne({ _id: me(res) });
    if (existing?.status === 'approved') throw new HttpError(409, 'already_approved');
    const doc: PartnerDoc = {
      _id: me(res), role, status: 'pending_review', rejectionReason: null, online: false, activeJobId: null,
      fullName: text(b.fullName, 'invalid_name', 2, 80),
      guarantor: { name: text(g.name, 'invalid_guarantor_name', 2, 80), phone: guarantorPhone },
      vehicle: v && { type: text(v.type, 'invalid_vehicle_type', 2, 30), plate: text(v.plate, 'invalid_plate', 4, 15).toUpperCase() },
      bank: { bankCode: text(bank.bankCode, 'invalid_bank_code', 2, 10), accountNumber },
      idDocumentFileId, vehiclePapersFileId, submittedAt: now(),
    };
    await c().partners.replaceOne({ _id: doc._id }, doc, { upsert: true });
    res.status(202).json(applicationView(doc));
  });

  r.post('/partner/online', partner, async (req, res) => {
    const b = body(req);
    const set = b.online === true
      ? { online: true, location: lagosPoint(b), locationAt: now() }
      : { online: false };
    const result = await c().partners.updateOne({ _id: me(res), status: 'approved' }, { $set: set });
    if (!result.matchedCount) throw new HttpError(403, 'not_approved');
    res.json({ online: set.online });
  });

  r.post('/partner/location', partner, async (req, res) => {
    await c().partners.updateOne({ _id: me(res) }, { $set: { location: lagosPoint(body(req)), locationAt: now() } });
    res.status(204).end();
  });

  r.get('/partner/offer', partner, async (_req, res) => {
    const offer = await c().offers.findOne({ partnerId: me(res), status: 'offered', expiresAt: { $gt: now() } });
    if (!offer) {
      res.json({ offer: null });
      return;
    }
    const base = { id: offer._id, kind: offer.kind, expiresAt: offer.expiresAt, earningKobo: offer.earningKobo };
    if (offer.kind === 'shopping') {
      const o = (await c().shopping.findOne({ _id: offer.jobId }))!;
      res.json({ offer: { ...base, pickup: o.store.address, dropoff: o.dropoff.address, itemCount: o.items.length } });
      return;
    }
    const j = (await c().jobs.findOne({ _id: offer.jobId }))!;
    res.json({ offer: { ...base, distanceKm: j.distanceKm, size: j.size, pickup: j.pickup.address, dropoff: j.dropoff.address } });
  });

  r.post('/partner/offers/:id/accept', partner, async (req, res) => {
    const { kind, jobId } = await jobs.accept(d, me(res), String(req.params.id), now());
    res.json(kind === 'shopping'
      ? shopperView((await c().shopping.findOne({ _id: jobId }))!)
      : riderView((await c().jobs.findOne({ _id: jobId }))!));
  });

  r.post('/partner/offers/:id/decline', partner, async (req, res) => {
    const result = await c().offers.updateOne(
      { _id: String(req.params.id), partnerId: me(res), status: 'offered' },
      { $set: { status: 'declined' } },
    );
    if (!result.matchedCount) throw new HttpError(409, 'offer_no_longer_available');
    res.status(204).end();
  });

  r.get('/partner/job', rider, async (_req, res) => {
    res.json(riderView(await jobs.activeJob(d, me(res))));
  });

  r.post('/partner/job/arrived-pickup', rider, async (_req, res) => {
    res.json(riderView(await jobs.arriveAtPickup(d, me(res))));
  });

  r.post('/partner/job/picked-up', rider, async (req, res) => {
    const photoId = text(body(req).photoFileId, 'photo_required', 1, 60);
    await files.assertOwned(photoId, me(res));
    res.json(riderView(await jobs.pickUp(d, deps.sendSms, me(res), photoId)));
  });

  r.post('/partner/job/arrived-dropoff', rider, async (_req, res) => {
    res.json(riderView(await jobs.arriveAtDropoff(d, me(res))));
  });

  r.post('/partner/job/deliver', rider, async (req, res) => {
    const b = body(req);
    const photoId = text(b.photoFileId, 'photo_required', 1, 60);
    await files.assertOwned(photoId, me(res));
    res.json(riderView(await jobs.deliver(d, me(res), { code: text(b.code, 'wrong_code', 6, 6), photoId })));
  });

  r.post('/partner/job/release', rider, async (req, res) => {
    await jobs.release(d, me(res), text(body(req).reason, 'reason_required', 3, 200));
    res.status(204).end();
  });

  r.get('/partner/earnings', partner, async (_req, res) => {
    const accounts = await partnerAccounts(d.db, me(res));
    const courierDone = await c().jobs.find({ partnerId: me(res), status: 'settled' }).sort({ createdAt: -1 }).limit(100).toArray();
    const shoppingDone = await c().shopping.find({ partnerId: me(res), status: 'reconciled' }).sort({ createdAt: -1 }).limit(100).toArray();
    res.json({
      unpaidKobo: await balanceOf(d.db, accounts.payable),
      jobs: [...courierDone, ...shoppingDone].map((j) => ({
        id: j._id, earningKobo: j.partnerEarningKobo, deliveredAt: j.history.findLast((h) => h.status === 'delivered')?.at,
      })),
    });
  });

  // ---- admin ----
  const anyAdmin = requireUser(deps, ...ADMIN_ROLES);
  const reviewer = requireUser(deps, 'admin_super', 'admin_operations');
  const actor = (res: express.Response) => ({ id: me(res), role: currentUser(res).roles.find((x) => x.startsWith('admin_'))! });
  const log = (res: express.Response, action: string, target: string, after: unknown) =>
    c().audit.insertOne({ actorId: me(res), actorRole: actor(res).role, action, target, before: null, after, createdAt: now() });

  r.get('/admin/partners', reviewer, async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending_review';
    const list = await c().partners.find({ status: status as PartnerDoc['status'] }).sort({ submittedAt: 1 }).limit(100).toArray();
    res.json({ partners: list.map(({ _id, ...p }) => ({ id: _id, ...p })) });
  });

  r.post('/admin/partners/:id/review', reviewer, async (req, res) => {
    const b = body(req);
    const id = String(req.params.id);
    if (b.decision !== 'approve' && b.decision !== 'reject') throw new HttpError(400, 'invalid_decision');
    const approved = b.decision === 'approve';
    const reason = approved ? null : text(b.reason, 'reason_required', 3, 300);
    if (id === me(res)) throw new HttpError(403, 'cannot_review_yourself');
    const result = await c().partners.updateOne(
      { _id: id, status: 'pending_review' },
      { $set: { status: approved ? 'approved' : 'rejected', rejectionReason: reason } },
    );
    if (!result.matchedCount) throw new HttpError(409, 'not_pending_review');
    if (approved) {
      const { role } = (await c().partners.findOne({ _id: id }))!;
      await c().users.updateOne({ _id: id }, { $addToSet: { roles: role } });
    }
    await log(res, 'review_partner', id, { decision: b.decision, reason });
    res.json({ status: approved ? 'approved' : 'rejected' });
  });

  // Every look at an identity document is recorded before it is shown.
  r.get('/admin/files/:id', reviewer, async (req, res) => {
    const id = String(req.params.id);
    await log(res, 'view_document', id, null);
    const file = await files.read(id);
    res.type(file.type).set('Cache-Control', 'no-store').send(file.data);
  });

  r.post('/admin/jobs/:id/reset-code-tries', reviewer, async (req, res) => {
    const id = String(req.params.id);
    const filter = { _id: id, status: 'at_dropoff' as const };
    const courierOrder = await c().jobs.updateOne(filter, { $set: { codeTries: 0 } });
    const shoppingOrder = await c().shopping.updateOne(filter, { $set: { codeTries: 0 } });
    if (!courierOrder.matchedCount && !shoppingOrder.matchedCount) throw new HttpError(409, 'wrong_step');
    await log(res, 'reset_code_tries', id, null);
    res.status(204).end();
  });

  r.get('/admin/settings/rider-share', anyAdmin, async (_req, res) => {
    res.json({ bps: await getRiderShareBps(d) });
  });

  r.put('/admin/settings/rider-share', requireUser(deps, 'admin_super'), async (req, res) => {
    await setRiderShareBps(d, body(req).bps, { id: me(res), role: 'admin_super' });
    res.json({ bps: await getRiderShareBps(d) });
  });

  return r;
}
