/* Gives an existing user an admin role: pnpm --filter @logistics/api make-admin 08031234567 admin_super */
import { normalisePhone } from './auth/phone.ts';
import { loadConfig } from './config.ts';
import { connect, disconnect } from './db.ts';
import { ADMIN_ROLES, col, type Role } from './schema.ts';

const phone = normalisePhone(process.argv[2]);
const role = process.argv[3] as Role;
if (!phone || !(ADMIN_ROLES as readonly string[]).includes(role)) {
  throw new Error(`Usage: make-admin <phone> <${ADMIN_ROLES.join('|')}>`);
}
const config = loadConfig();
const d = await connect(config.mongoUri, config.mongoDb);
try {
  const { users, audit } = col(d.db);
  const user = await users.findOne({ phone });
  if (!user) throw new Error('No account with that number. Sign in once first.');
  await users.updateOne({ _id: user._id }, { $addToSet: { roles: role } });
  await audit.insertOne({
    actorId: null, actorRole: 'command_line', action: 'grant_role', target: user._id,
    before: user.roles, after: [...new Set([...user.roles, role])], createdAt: new Date(),
  });
  console.log(`${phone} is now ${role}`);
} finally {
  await disconnect(d);
}
