import { useSyncExternalStore } from "react";
import type { Guest, Room } from "./api";

/**
 * Small typed localStorage store with cross-tab sync. Holds the guest identity
 * (signed token), owner keys for rooms you created, and recently visited rooms.
 */
function store<T>(key: string, fallback: T) {
  const listeners = new Set<() => void>();
  let cache: T | undefined;
  const read = (): T => {
    if (cache !== undefined) return cache;
    try {
      cache = (JSON.parse(localStorage.getItem(key) ?? "null") as T | null) ?? fallback;
    } catch {
      cache = fallback;
    }
    return cache;
  };
  const write = (value: T) => {
    cache = value;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage unavailable: keep in memory */
    }
    listeners.forEach((l) => l());
  };
  const subscribe = (l: () => void) => {
    listeners.add(l);
    const onStorage = (e: StorageEvent) => {
      if (e.key === key) {
        cache = undefined;
        l();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(l);
      window.removeEventListener("storage", onStorage);
    };
  };
  return { read, write, use: () => useSyncExternalStore(subscribe, read, () => fallback) };
}

export type Identity = { guest: Guest; token: string };
export const identity = store<Identity | null>("parley:identity", null);
export const ownerKeys = store<Record<string, string>>("parley:owner-keys", {});
export const recentRooms = store<(Pick<Room, "slug" | "name"> & { visitedAt: string })[]>(
  "parley:recent",
  [],
);

export function rememberRoom(room: Pick<Room, "slug" | "name">) {
  const rest = recentRooms.read().filter((r) => r.slug !== room.slug);
  recentRooms.write(
    [{ slug: room.slug, name: room.name, visitedAt: new Date().toISOString() }, ...rest].slice(
      0,
      12,
    ),
  );
}
