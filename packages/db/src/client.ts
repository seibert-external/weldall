import { PrismaClient, type Prisma } from "@prisma/client";

type Callback = () => void;
// The lists live beside the client: a module reload in development keeps both.
const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  prismaAfterCommit?: WeakMap<object, Callback[]>;
};
const afterCommitCallbacks = (globalForPrisma.prismaAfterCommit ??= new WeakMap());

export const db = globalForPrisma.prisma ?? createClient();
if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;

/** Runs the callback once the transaction has committed, and never if it rolls back. */
export function afterCommit(tx: Prisma.TransactionClient, callback: Callback): void {
  const callbacks = afterCommitCallbacks.get(tx);
  if (callbacks) callbacks.push(callback);
  // Not in a transaction of this client: callers without one pass `db`.
  else run(callback);
}

function createClient(): PrismaClient {
  const client = new PrismaClient();
  const transaction = client.$transaction.bind(client) as (...args: unknown[]) => Promise<unknown>;
  client.$transaction = ((operation: unknown, ...options: unknown[]) => {
    if (typeof operation !== "function") return transaction(operation, ...options);
    const callbacks: Callback[] = [];
    return transaction(
      (tx: object) => {
        afterCommitCallbacks.set(tx, callbacks);
        return operation(tx);
      },
      ...options,
    ).then((result) => {
      callbacks.forEach(run);
      return result;
    });
  }) as PrismaClient["$transaction"];
  return client;
}

function run(callback: Callback): void {
  try {
    callback();
  } catch {
    // The data is committed: a failing callback must not turn the request into an error.
  }
}
