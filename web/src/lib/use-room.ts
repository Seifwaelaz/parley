import { useCallback, useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { api, type Guest, type Message, type Room } from "./api";

export type ConnectionStatus = "connecting" | "live" | "reconnecting" | "paused" | "error";
/** A message the server hasn't confirmed yet (optimistic UI). */
export type Pending = {
  clientId: string;
  text: string;
  failed: boolean;
  author: Guest;
  createdAt: string;
};

type Ack<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: { code: string; message: string; retryAfterMs?: number } };

const HIDDEN_DISCONNECT_MS = 60_000;
const TYPING_TTL_MS = 3_500;

/** ObjectId hex strings are time-ordered, so plain string order is chronological. */
const byId = (a: Message, b: Message) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function merge(list: Message[], incoming: Message[]): Message[] {
  const map = new Map(list.map((m) => [m.id, m]));
  for (const m of incoming) map.set(m.id, m);
  return [...map.values()].sort(byId);
}

/**
 * Everything a chat room needs from the server:
 * - history over REST, live events over Socket.IO
 * - optimistic sends with a client id (a retry can never create a duplicate)
 * - catch-up after any reconnect (Vercel closes WebSockets at the function's max
 *   duration; the client reconnects and fetches whatever it missed)
 * - pauses the connection while the tab is hidden, which keeps idle tabs from
 *   holding serverless instances open
 */
export function useRoom(slug: string, identity: { guest: Guest; token: string } | null) {
  const [room, setRoom] = useState<Room | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [online, setOnline] = useState<Guest[]>([]);
  const [typing, setTyping] = useState<Record<string, { guest: Guest; until: number }>>({});
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [hasMore, setHasMore] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const lastIdRef = useRef<string | null>(null);

  useEffect(() => {
    lastIdRef.current = messages.at(-1)?.id ?? lastIdRef.current;
  }, [messages]);

  // Initial history.
  useEffect(() => {
    let current = true;
    Promise.all([
      api<{ room: Room; online: Guest[] }>(`/rooms/${slug}`),
      api<{ messages: Message[]; hasMore: boolean }>(`/rooms/${slug}/messages?limit=50`),
    ])
      .then(([r, h]) => {
        if (!current) return;
        setRoom(r.room);
        setOnline(r.online);
        setMessages(h.messages);
        setHasMore(h.hasMore);
      })
      .catch(() => current && setNotFound(true));
    return () => {
      current = false;
    };
  }, [slug]);

  // Live connection (needs an identity).
  useEffect(() => {
    if (!identity || notFound) return;
    const socket = io({
      path: "/api/socket.io",
      transports: ["websocket"],
      auth: { token: identity.token },
      reconnectionDelayMax: 10_000,
    });
    socketRef.current = socket;
    let connectedBefore = false;

    const catchUp = async () => {
      let after = lastIdRef.current;
      // Page through everything missed (normally zero or one page).
      for (let i = 0; i < 20 && after; i++) {
        const r = await api<{ messages: Message[]; hasMore: boolean }>(
          `/rooms/${slug}/messages?after=${after}&limit=100`,
        );
        setMessages((prev) => merge(prev, r.messages));
        after = r.messages.at(-1)?.id ?? null;
        if (!r.hasMore) break;
      }
    };

    socket.on("connect", () => {
      void (async () => {
        const res = (await socket.emitWithAck("room:join", { slug })) as Ack<{ room: Room }>;
        if (!res.ok) {
          setStatus("error");
          return;
        }
        setRoom(res.room);
        setStatus("live");
        if (connectedBefore) await catchUp();
        connectedBefore = true;
      })();
    });
    socket.on("disconnect", (reason) => {
      setStatus(reason === "io client disconnect" ? "paused" : "reconnecting");
    });
    socket.on("connect_error", (err) => {
      setStatus(err.message === "UNAUTHORIZED" ? "error" : "reconnecting");
    });
    socket.on("message:new", (m: Message) => {
      setMessages((prev) => merge(prev, [m]));
      setPending((prev) => prev.filter((p) => p.clientId !== m.clientId));
      setTyping((prev) => {
        const { [m.author.id]: _, ...rest } = prev;
        return rest;
      });
    });
    socket.on("message:updated", (m: Message) => setMessages((prev) => merge(prev, [m])));
    socket.on("presence", ({ online: o }: { online: Guest[] }) => setOnline(o));
    socket.on("room:updated", (r: Room) => setRoom(r));
    socket.on("typing", ({ guest }: { guest: Guest }) => {
      setTyping((prev) => ({ ...prev, [guest.id]: { guest, until: Date.now() + TYPING_TTL_MS } }));
    });

    // Pause while hidden for a while; resume (and catch up) when visible again.
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
    const onVisibility = () => {
      clearTimeout(hiddenTimer);
      if (document.hidden) {
        hiddenTimer = setTimeout(() => socket.disconnect(), HIDDEN_DISCONNECT_MS);
      } else if (socket.disconnected) {
        setStatus("connecting");
        socket.connect();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      clearTimeout(hiddenTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      socket.close();
      socketRef.current = null;
    };
  }, [slug, identity, notFound]);

  // Expire stale typing indicators.
  useEffect(() => {
    const id = setInterval(() => {
      setTyping((prev) => {
        const now = Date.now();
        const live = Object.entries(prev).filter(([, t]) => t.until > now);
        return live.length === Object.keys(prev).length ? prev : Object.fromEntries(live);
      });
    }, 1000);
    return () => clearInterval(id);
  }, []);

  const emit = useCallback(async <T>(event: string, payload: unknown): Promise<Ack<T>> => {
    const socket = socketRef.current;
    if (!socket?.connected)
      return { ok: false, error: { code: "OFFLINE", message: "Not connected" } };
    try {
      return (await socket.timeout(10_000).emitWithAck(event, payload)) as Ack<T>;
    } catch {
      return { ok: false, error: { code: "TIMEOUT", message: "The server didn't respond" } };
    }
  }, []);

  const deliver = useCallback(
    async (p: Pending) => {
      const res = await emit<{ message: Message }>("message:send", {
        slug,
        clientId: p.clientId,
        text: p.text,
      });
      if (res.ok) {
        setMessages((prev) => merge(prev, [res.message]));
        setPending((prev) => prev.filter((x) => x.clientId !== p.clientId));
      } else {
        setPending((prev) =>
          prev.map((x) => (x.clientId === p.clientId ? { ...x, failed: true } : x)),
        );
      }
      return res;
    },
    [emit, slug],
  );

  const send = useCallback(
    (text: string) => {
      if (!identity) return;
      const p: Pending = {
        clientId: crypto.randomUUID(),
        text,
        failed: false,
        author: identity.guest,
        createdAt: new Date().toISOString(),
      };
      setPending((prev) => [...prev, p]);
      void deliver(p);
    },
    [deliver, identity],
  );

  /** Same clientId: if the first attempt actually landed, the server returns it, no duplicate. */
  const retry = useCallback(
    (clientId: string) => {
      const p = pending.find((x) => x.clientId === clientId);
      if (!p) return;
      setPending((prev) =>
        prev.map((x) => (x.clientId === clientId ? { ...x, failed: false } : x)),
      );
      void deliver({ ...p, failed: false });
    },
    [deliver, pending],
  );

  const discard = useCallback(
    (clientId: string) => setPending((prev) => prev.filter((x) => x.clientId !== clientId)),
    [],
  );

  const loadOlder = useCallback(async () => {
    const oldest = messages[0]?.id;
    if (!oldest) return;
    const r = await api<{ messages: Message[]; hasMore: boolean }>(
      `/rooms/${slug}/messages?before=${oldest}&limit=50`,
    );
    setMessages((prev) => merge(prev, r.messages));
    setHasMore(r.hasMore);
  }, [messages, slug]);

  const notifyTyping = useCallback(() => {
    socketRef.current?.volatile.emit("typing", { slug });
  }, [slug]);

  const replace = (res: Ack<{ message: Message }>) => {
    if (res.ok) setMessages((prev) => merge(prev, [res.message]));
    return res;
  };

  return {
    room,
    setRoom,
    messages,
    pending,
    online,
    typing: Object.values(typing)
      .filter((t) => t.guest.id !== identity?.guest.id)
      .map((t) => t.guest),
    status,
    hasMore,
    notFound,
    send,
    retry,
    discard,
    loadOlder,
    notifyTyping,
    edit: async (id: string, text: string) =>
      replace(await emit<{ message: Message }>("message:edit", { slug, id, text })),
    remove: async (id: string, ownerKey?: string) =>
      replace(await emit<{ message: Message }>("message:delete", { slug, id, ownerKey })),
    react: async (id: string, emoji: string) =>
      replace(await emit<{ message: Message }>("reaction:toggle", { slug, id, emoji })),
  };
}
