// Child-process entry: revokes one session through the real revokeSession against DATABASE_URL.
import { revokeSession } from "../../src/auth.js";
import { pool } from "../../src/db.js";

const [userId, jti, issuedAt] = process.argv.slice(2);
await revokeSession(userId!, jti!, Number(issuedAt));
await pool.end();
process.exit(0);
