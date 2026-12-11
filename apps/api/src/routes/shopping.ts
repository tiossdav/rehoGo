import express, { Router } from 'express';
import { currentUser, requireUser } from '../auth/middleware.ts';
import { normalisePhone } from '../auth/phone.ts';
import type { AuthDeps } from '../auth/service.ts';
import type { FileStore } from '../files.ts';
import { body, HttpError } from '../http.ts';
import { amount, place, text } from '../input.ts';
import type { OpayClient } from '../payments/opay.ts';
import { ADMIN_ROLES, col } from '../schema.ts';
import * as customer from '../shopping/service.ts';
import { getShoppingSettings, setShoppingSettings, type ShoppingSettings } from '../shopping/settings.ts';
import * as shopper from '../shopping/shopper.ts';
import { type ShoppingDoc, SUBSTITUTION } from '../shopping/types.ts';

const customerView = (o: ShoppingDoc) => ({
  id: o._id, status: o.status, store: o.store, dropoff: o.dropoff, receiver: o.receiver, items: o.items, price: o.price,
  approvedExtraKobo: o.approvedExtraKobo, approval: o.approval, receiptIds: o.receiptIds, createdAt: o.createdAt,
  history: o.history.map(({ status, at }) => ({ status, at })),
  deliveryCode: ['on_the_way', 'at_dropoff'].includes(o.status) ? (o.deliveryCode ?? null) : null,
  // Shown once the order is finished.
  summary: o.status === 'reconciled' ? summary(o) : null,
});

function summary(o: ShoppingDoc) {
  const itemsKobo = o.items.reduce((sum, i) => sum + (i.priceKobo ?? 0), 0);
  const finalKobo = itemsKobo + o.price.serviceFeeKobo + o.price.deliveryFeeKobo;
  const paidKobo = o.price.totalKobo + o.approvedExtraKobo;
  return { paidKobo, itemsKobo, finalKobo, returnedKobo: paidKobo - finalKobo };
}

// No phone numbers and never the delivery code.
export const shopperView = (o: ShoppingDoc) => ({
  id: o._id, kind: 'shopping', status: o.status, store: o.store, dropoff: o.dropoff, receiverName: o.receiver.name,
  items: o.items, approval: o.approval, floatSentKobo: o.floatSentKobo,
  limitKobo: o.price.authorisedLimitKobo + o.approvedExtraKobo, earningKobo: o.partnerEarningKobo,
});

export function shoppingRoutes(deps: AuthDeps, files: FileStore, opay?: OpayClient) {
  const r = Router();
  const d = deps.d;
  const signedIn = requireUser(deps);
  const asShopper = requireUser(deps, 'shopper');
  const now = () => deps.now?.() ?? new Date();
  const me = (res: express.Response) => currentUser(res)._id;
  const id = (req: express.Request) => String(req.params.id);
  const optional = (v: unknown, code: string, max: number) => (v ? text(v, code, 1, max) : null);

  r.get('/shopping/price-list', signedIn, async (_req, res) => {
    res.json({ items: (await getShoppingSettings(d))?.priceList ?? [] });
  });

  r.post('/shopping/orders', signedIn, async (req, res) => {
    const b = body(req);
    if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 50) throw new HttpError(400, 'invalid_items');
    const items = b.items.map((raw): customer.NewItem => {
      const i = body({ body: raw });
      const quantity = i.quantity;
      if (typeof quantity !== 'number' || !(quantity > 0 && quantity <= 1000)) throw new HttpError(400, 'invalid_quantity');
      const substitution = i.substitution as customer.NewItem['substitution'];
      if (!SUBSTITUTION.includes(substitution)) throw new HttpError(400, 'invalid_substitution');
      return {
        name: text(i.name, 'invalid_item_name', 2, 100), unit: text(i.unit, 'invalid_unit', 1, 30), quantity, substitution,
        note: optional(i.note, 'invalid_note', 200),
        ...(i.budgetKobo === undefined ? {} : { budgetKobo: amount(i.budgetKobo) }),
        ...(typeof i.priceListId === 'string' ? { priceListId: i.priceListId } : {}),
      };
    });
    // The customer receives it unless they name someone else.
    let receiver = { name: currentUser(res).fullName ?? 'Customer', phone: currentUser(res).phone };
    if (b.receiver !== undefined) {
      const x = body({ body: b.receiver });
      const phone = normalisePhone(x.phone);
      if (!phone) throw new HttpError(400, 'invalid_receiver_phone');
      receiver = { name: text(x.name, 'invalid_receiver_name', 2, 80), phone };
    }
    const order = await customer.createOrder(d, {
      customerId: me(res), store: place(b.store, 'store'), dropoff: place(b.dropoff, 'dropoff'), receiver, items, now: now(),
    });
    res.status(201).json(customerView(order));
  });

  r.get('/shopping/orders', signedIn, async (_req, res) => {
    const list = await col(d.db).shopping.find({ customerId: me(res) }).sort({ createdAt: -1 }).limit(50).toArray();
    res.json({ orders: list.map(customerView) });
  });

  r.get('/shopping/orders/:id', signedIn, async (req, res) => {
    const order = await customer.findOrder(d, me(res), id(req));
    const p = order.partnerId ? await col(d.db).partners.findOne({ _id: order.partnerId }) : null;
    const live = shopper.SHOPPER_ACTIVE.includes(order.status);
    res.json({ ...customerView(order), shopper: p && { name: p.fullName, location: live ? (p.location ?? null) : null } });
  });

  r.get('/shopping/orders/:id/proof/:fileId', signedIn, async (req, res) => {
    const o = await customer.findOrder(d, me(res), id(req));
    const fileId = String(req.params.fileId);
    const mine = [...o.items.map((i) => i.photoId), ...o.receiptIds, o.deliveryPhotoId];
    if (!mine.includes(fileId)) throw new HttpError(404, 'not_found');
    const file = await files.read(fileId);
    res.type(file.type).set('Cache-Control', 'private, no-store').send(file.data);
  });

  r.post('/shopping/orders/:id/pay', signedIn, async (req, res) => {
    const { method } = body(req);
    if (method === 'wallet') {
      res.json({ order: customerView(await customer.payFromWallet(d, me(res), id(req))) });
      return;
    }
    if (method !== 'checkout' && method !== 'transfer') throw new HttpError(400, 'invalid_method');
    if (!opay) throw new HttpError(503, 'payments_not_configured');
    const p = await customer.payWithOpay(d, opay, { customerId: me(res), jobId: id(req), method });
    res.status(201).json({
      payment: { reference: p._id, status: p.status, amountKobo: p.amountKobo, cashierUrl: p.cashierUrl, transfer: p.transfer ?? null },
    });
  });

  r.post('/shopping/orders/:id/cancel', signedIn, async (req, res) => {
    res.json(customerView(await customer.cancelOrder(d, me(res), id(req))));
  });

  r.post('/shopping/orders/:id/approval', signedIn, async (req, res) => {
    const { approve } = body(req);
    if (typeof approve !== 'boolean') throw new HttpError(400, 'invalid_answer');
    res.json(customerView(await customer.answerApproval(d, { customerId: me(res), jobId: id(req), approve, now: now() })));
  });

  r.post('/shopping/orders/:id/search-again', signedIn, async (req, res) => {
    const result = await col(d.db).shopping.updateOne(
      { _id: id(req), customerId: me(res), status: 'no_partner' },
      { $set: { status: 'matching' }, $push: { history: { status: 'matching', at: now(), actor: me(res) } } },
    );
    if (!result.matchedCount) throw new HttpError(409, 'not_waiting_for_a_shopper');
    res.json(customerView(await customer.findOrder(d, me(res), id(req))));
  });

  // ---- shopper ----
  const owned = async (value: unknown, ownerId: string) => {
    const fileId = text(value, 'photo_required', 1, 60);
    await files.assertOwned(fileId, ownerId);
    return fileId;
  };

  r.get('/partner/shopping', asShopper, async (_req, res) => {
    res.json(shopperView(await shopper.activeOrder(d, me(res))));
  });

  r.post('/partner/shopping/items/:id/buy', asShopper, async (req, res) => {
    const b = body(req);
    res.json(shopperView(await shopper.buyItem(d, {
      partnerId: me(res), itemId: id(req), priceKobo: amount(b.priceKobo),
      photoId: await owned(b.photoFileId, me(res)), substituteName: optional(b.substituteName, 'invalid_substitute', 100),
    })));
  });

  r.post('/partner/shopping/items/:id/unavailable', asShopper, async (req, res) => {
    res.json(shopperView(await shopper.markUnavailable(d, me(res), id(req))));
  });

  r.post('/partner/shopping/items/:id/ask', asShopper, async (req, res) => {
    const b = body(req);
    res.json(shopperView(await shopper.askCustomer(d, {
      partnerId: me(res), itemId: id(req), priceKobo: amount(b.priceKobo),
      substituteName: optional(b.substituteName, 'invalid_substitute', 100), now: now(),
    })));
  });

  r.post('/partner/shopping/finish', asShopper, async (req, res) => {
    const { receiptFileIds } = body(req);
    if (!Array.isArray(receiptFileIds) || receiptFileIds.length > 10) throw new HttpError(400, 'invalid_receipts');
    const receiptIds: string[] = [];
    for (const f of receiptFileIds) receiptIds.push(await owned(f, me(res)));
    res.json(shopperView(await shopper.finishShopping(d, deps.sendSms, { partnerId: me(res), receiptIds })));
  });

  r.post('/partner/shopping/arrived-dropoff', asShopper, async (_req, res) => {
    res.json(shopperView(await shopper.arriveAtDropoff(d, me(res))));
  });

  r.post('/partner/shopping/deliver', asShopper, async (req, res) => {
    const b = body(req);
    const photoId = await owned(b.photoFileId, me(res));
    res.json(shopperView(await shopper.deliver(d, me(res), { code: text(b.code, 'wrong_code', 6, 6), photoId })));
  });

  r.post('/partner/shopping/release', asShopper, async (req, res) => {
    await shopper.release(d, me(res), text(body(req).reason, 'reason_required', 3, 200));
    res.status(204).end();
  });

  // ---- admin ----
  const actor = (res: express.Response) => ({ id: me(res), role: currentUser(res).roles.find((x) => x.startsWith('admin_'))! });

  r.get('/admin/shopping/floats-due', requireUser(deps, 'admin_super', 'admin_finance'), async (_req, res) => {
    const list = await col(d.db).shopping.find({ status: { $in: ['assigned', 'shopping', 'awaiting_approval'] } }).sort({ paidAt: 1 }).toArray();
    const due = [];
    for (const o of list.filter((x) => shopper.floatDue(x) > 0)) {
      const p = (await col(d.db).partners.findOne({ _id: o.partnerId! }))!;
      due.push({ orderId: o._id, amountKobo: shopper.floatDue(o), shopper: p.fullName, bank: p.bank });
    }
    res.json({ due });
  });

  r.post('/admin/shopping/:id/float-sent', requireUser(deps, 'admin_super', 'admin_finance'), async (req, res) => {
    const b = body(req);
    await shopper.recordFloatSent(d, {
      jobId: id(req), amountKobo: amount(b.amountKobo), reference: text(b.reference, 'reference_required', 3, 100), actor: actor(res),
    });
    res.status(204).end();
  });

  r.post('/admin/shopping/:id/cancel', requireUser(deps, 'admin_super', 'admin_operations'), async (req, res) => {
    const b = body(req);
    await shopper.adminCancel(d, {
      jobId: id(req), reason: text(b.reason, 'reason_required', 3, 200), floatReturned: b.floatReturned === true, actor: actor(res),
    });
    res.status(204).end();
  });

  r.get('/admin/settings/shopping', requireUser(deps, ...ADMIN_ROLES), async (_req, res) => {
    res.json({ settings: await getShoppingSettings(d) });
  });

  r.put('/admin/settings/shopping', requireUser(deps, 'admin_super'), async (req, res) => {
    await setShoppingSettings(d, body(req) as unknown as ShoppingSettings, { id: me(res), role: 'admin_super' });
    res.json({ settings: await getShoppingSettings(d) });
  });

  return r;
}
