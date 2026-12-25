import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";

const adapter = new PrismaPg({
  connectionString:
    process.env.DATABASE_URL ?? "postgres://app:app@127.0.0.1:5432/orchestrator",
  max: 20,
});

export const prisma = new PrismaClient({ adapter });
