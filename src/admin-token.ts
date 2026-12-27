import { issueToken } from "./app";

const adminId = process.argv[2];
if (!adminId) {
  console.error("Usage: npm run admin-token -- <admin-id>");
  process.exit(1);
}

console.log(issueToken({ id: adminId, role: "admin", capacity: 0 }));
