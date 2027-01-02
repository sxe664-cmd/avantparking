import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { AppError } from "./server/errors";

// The most one transaction can take: up to five seconds waiting for another writer, then the write itself.
export const DB_QUERY_BUDGET_MS = 6_000;

const propertyScope = new AsyncLocalStorage<number>();

/** Runs fn with every transaction() inside it limited to one property's rows. */
export async function withProperty<T>(propertyId: number, fn: () => Promise<T>): Promise<T> {
  if (!Number.isSafeInteger(propertyId) || propertyId < 1) {
    throw new AppError("configuration_error", "A property ID must be a positive integer.");
  }
  try {
    return await propertyScope.run(propertyId, fn);
  } catch (error) {
    // Callers often report a failure after its scope has ended; remember where it happened.
    // The innermost scope records first. Errors are created per throw here, so none is reused across properties.
    if (typeof error === "object" && error !== null && !errorProperties.has(error)) errorProperties.set(error, propertyId);
    throw error;
  }
}

const errorProperties = new WeakMap<object, number>();

/** The property of the current request, or of the scope an error was thrown in. */
export function currentPropertyId(error?: unknown): number | undefined {
  return propertyScope.getStore()
    ?? (typeof error === "object" && error !== null ? errorProperties.get(error) : undefined)
    ?? testProperty;
}

let testProperty: number | undefined;
/** Tests that call services directly, outside a request, opt in to one property here. Never called by the app. */
export function useTestProperty(propertyId: number | undefined): void {
  testProperty = propertyId;
}

export function camelRows<T>(rows: Record<string, unknown>[]): T[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
        value,
      ]),
    ) as T,
  );
}
