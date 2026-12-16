import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

// Create the client lazily only when accessed
function getPrismaClient() {
  if (!globalForPrisma.prisma) {
    if (
      process.env.NODE_ENV === 'production' &&
      process.env.DATABASE_URL &&
      !process.env.DATABASE_URL.includes('connection_limit=')
    ) {
      console.warn(
        '[Prisma] DATABASE_URL lacks connection_limit in production; consider appending ?connection_limit=5'
      );
    }
    globalForPrisma.prisma = new PrismaClient();
  }
  return globalForPrisma.prisma;
}

export const prisma = new Proxy({} as PrismaClient, {
  get(target, prop) {
    return Reflect.get(getPrismaClient(), prop);
  }
});

export default prisma;
