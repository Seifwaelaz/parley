import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { Link, useParams } from "react-router";
import {
  api,
  errorMessage,
  REACTIONS,
  type Guest,
  type Message,
  type Room as RoomT,
  type Stats,
} from "../lib/api";
import { fmtTime, fmtWhen } from "../lib/format";
import { identity as identityStore, ownerKeys, rememberRoom, type Identity } from "../lib/storage";
import { useRoom, type ConnectionStatus, type Pending } from "../lib/use-room";
import { Avatar, Button, Modal, inputClass } from "../components/ui";

export function Room() {
  const { slug = "" } = useParams();
  const identity = identityStore.use();
  const owners = ownerKeys.use();
  const ownerKey = owners[slug];
  const r = useRoom(slug, identity);
  const [showStats, setShowStats] = useState(false);

  useEffect(() => {
    if (r.room) {
      rememberRoom(r.room);
      document.title = `${r.room.name} · Parley`;
    }
  }, [r.room]);

  if (r.notFound) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-3 px-4 text-center">
        <h1 className="text-xl font-semibold">Room not found</h1>
        <p className="text-zinc-500">It may have expired after 30 days without activity.</p>
        <Link to="/" className="text-indigo-600 hover:underline">
          Start a new room
        </Link>
      </main>
    );
  }

  return (
    <div className="flex h-dvh flex-col">
      {!identity && <NamePrompt />}
      <Header
        room={r.room}
        online={r.online}
        status={r.status}
        ownerKey={ownerKey}
        onStats={() => setShowStats((s) => !s)}
        onRenamed={r.setRoom}
      />
      <div className="flex min-h-0 flex-1">
        <MessageList
          messages={r.messages}
          pending={r.pending}
          me={identity?.guest ?? null}
          isOwner={Boolean(ownerKey)}
          hasMore={r.hasMore}
          onLoadOlder={r.loadOlder}
          onRetry={r.retry}
          onDiscard={r.discard}
          onReact={(id, e) => void r.react(id, e)}
          onEdit={r.edit}
          onDelete={(id) => void r.remove(id, ownerKey)}
        />
        {showStats && <StatsPanel slug={slug} onClose={() => setShowStats(false)} />}
      </div>
      <Composer
        disabled={!identity || r.status !== "live"}
        typing={r.typing}
        onSend={r.send}
        onTyping={r.notifyTyping}
      />
    </div>
  );
}

// ---- header -----------------------------------------------------------------

function Header({
  room,
  online,
  status,
  ownerKey,
  onStats,
  onRenamed,
}: {
  room: RoomT | null;
  online: Guest[];
  status: ConnectionStatus;
  ownerKey: string | undefined;
  onStats: () => void;
  onRenamed: (r: RoomT) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);

  async function rename(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = new FormData(e.currentTarget).get("name");
    if (!room || typeof name !== "string" || !name.trim()) return setEditing(false);
    const res = await api<{ room: RoomT }>(`/rooms/${room.slug}`, {
      method: "PATCH",
      body: { name },
      headers: { "x-owner-key": ownerKey ?? "" },
    }).catch(() => null);
    if (res) onRenamed(res.room);
    setEditing(false);
  }

  return (
    <header className="flex flex-wrap items-center gap-3 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
      <Link
        to="/"
        className="text-sm font-bold text-indigo-600 dark:text-indigo-400"
        aria-label="Parley home"
      >
        P
      </Link>
      <div className="min-w-0 flex-1">
        {editing ? (
          <form onSubmit={(e) => void rename(e)}>
            <input
              name="name"
              defaultValue={room?.name}
              autoFocus
              maxLength={80}
              onBlur={() => setEditing(false)}
              className={`${inputClass} py-1`}
              aria-label="Room name"
            />
          </form>
        ) : (
          <h1 className="truncate font-semibold">
            {room?.name ?? "…"}
            {ownerKey && (
              <button
                onClick={() => setEditing(true)}
                className="ml-2 text-xs font-normal text-zinc-400 hover:text-zinc-600"
                aria-label="Rename room"
              >
                rename
              </button>
            )}
          </h1>
        )}
        <StatusLine status={status} count={online.length} />
      </div>
      <div
        className="flex -space-x-2"
        aria-label={`${online.length} online: ${online.map((g) => g.name).join(", ")}`}
      >
        {online.slice(0, 5).map((g) => (
          <span key={g.id} className="rounded-full ring-2 ring-white dark:ring-zinc-950">
            <Avatar guest={g} size="sm" />
          </span>
        ))}
        {online.length > 5 && (
          <span className="ml-3 self-center text-xs text-zinc-500">+{online.length - 5}</span>
        )}
      </div>
      <Button variant="ghost" onClick={onStats} aria-label="Room stats">
        Stats
      </Button>
      <Button
        variant="secondary"
        onClick={() => {
          void navigator.clipboard.writeText(location.href).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? "Link copied" : "Share link"}
      </Button>
    </header>
  );
}

function StatusLine({ status, count }: { status: ConnectionStatus; count: number }) {
  const label = {
    connecting: "Connecting…",
    live: `${count} online`,
    reconnecting: "Reconnecting…",
    paused: "Paused while the tab was hidden",
    error: "Connection refused",
  }[status];
  return (
    <p className="flex items-center gap-1.5 text-xs text-zinc-500" aria-live="polite">
      <span
        className={`size-1.5 rounded-full ${status === "live" ? "bg-emerald-500" : status === "error" ? "bg-red-500" : "bg-amber-500"}`}
      />
      {label}
    </p>
  );
}

// ---- messages ---------------------------------------------------------------

function MessageList(props: {
  messages: Message[];
  pending: Pending[];
  me: Guest | null;
  isOwner: boolean;
  hasMore: boolean;
  onLoadOlder: () => Promise<void>;
  onRetry: (clientId: string) => void;
  onDiscard: (clientId: string) => void;
  onReact: (id: string, emoji: string) => void;
  onEdit: (id: string, text: string) => Promise<unknown>;
  onDelete: (id: string) => void;
}) {
  const { messages, pending, me } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const prevHeight = useRef<number | null>(null);
  const [now] = useState(Date.now);

  // Stay pinned to the bottom when new messages arrive, unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (prevHeight.current !== null) {
      // After loading older messages, keep the view where it was.
      el.scrollTop += el.scrollHeight - prevHeight.current;
      prevHeight.current = null;
    } else if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, pending]);

  const loadOlder = async () => {
    prevHeight.current = scroller.current?.scrollHeight ?? null;
    await props.onLoadOlder();
  };

  return (
    <div
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
      className="min-w-0 flex-1 overflow-y-auto px-4 py-4"
      role="log"
      aria-label="Messages"
    >
      {props.hasMore && (
        <div className="mb-4 text-center">
          <Button variant="ghost" onClick={() => void loadOlder()}>
            Load older messages
          </Button>
        </div>
      )}
      {messages.length === 0 && pending.length === 0 && (
        <p className="mt-20 text-center text-sm text-zinc-500">
          No messages yet. Say hi, then share the link.
        </p>
      )}
      <ol className="space-y-0.5">
        {messages.map((m, i) => {
          const prev = messages[i - 1];
          const grouped =
            prev &&
            prev.author.id === m.author.id &&
            Date.parse(m.createdAt) - Date.parse(prev.createdAt) < 5 * 60_000;
          return (
            <MessageItem
              key={m.id}
              m={m}
              grouped={Boolean(grouped)}
              now={now}
              mine={m.author.id === me?.id}
              canDelete={m.author.id === me?.id || props.isOwner}
              meId={me?.id}
              onReact={props.onReact}
              onEdit={props.onEdit}
              onDelete={props.onDelete}
            />
          );
        })}
        {pending.map((p) => (
          <li key={p.clientId} className="flex gap-3 py-1 pl-12 opacity-70">
            <div className="min-w-0">
              <p className="text-sm break-words whitespace-pre-wrap">{p.text}</p>
              {p.failed ? (
                <p className="text-xs text-red-600">
                  Not sent.{" "}
                  <button className="underline" onClick={() => props.onRetry(p.clientId)}>
                    Retry
                  </button>{" "}
                  ·{" "}
                  <button className="underline" onClick={() => props.onDiscard(p.clientId)}>
                    Discard
                  </button>
                </p>
              ) : (
                <p className="text-xs text-zinc-400">Sending…</p>
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

function MessageItem({
  m,
  grouped,
  now,
  mine,
  canDelete,
  meId,
  onReact,
  onEdit,
  onDelete,
}: {
  m: Message;
  grouped: boolean;
  now: number;
  mine: boolean;
  canDelete: boolean;
  meId: string | undefined;
  onReact: (id: string, emoji: string) => void;
  onEdit: (id: string, text: string) => Promise<unknown>;
  onDelete: (id: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [picker, setPicker] = useState(false);
  const reactions = Object.entries(m.reactions);

  return (
    <li
      className={`group relative flex gap-3 rounded-lg px-2 py-1 hover:bg-zinc-50 dark:hover:bg-zinc-900 ${grouped ? "" : "mt-3"}`}
    >
      <div className="w-9 shrink-0">{!grouped && <Avatar guest={m.author} />}</div>
      <div className="min-w-0 flex-1">
        {!grouped && (
          <p className="flex items-baseline gap-2">
            <span className="text-sm font-semibold" style={{ color: m.author.color }}>
              {m.author.name}
            </span>
            <time className="text-xs text-zinc-400" dateTime={m.createdAt}>
              {fmtWhen(m.createdAt, now)}
            </time>
          </p>
        )}
        {m.deleted ? (
          <p className="text-sm text-zinc-400 italic">Message deleted</p>
        ) : editing ? (
          <EditBox
            initial={m.text}
            onCancel={() => setEditing(false)}
            onSave={async (text) => {
              await onEdit(m.id, text);
              setEditing(false);
            }}
          />
        ) : (
          <p className="text-sm break-words whitespace-pre-wrap">
            <Linkified text={m.text} />
            {m.editedAt && <span className="ml-1 text-xs text-zinc-400">(edited)</span>}
          </p>
        )}
        {reactions.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {reactions.map(([emoji, ids]) => (
              <button
                key={emoji}
                onClick={() => onReact(m.id, emoji)}
                aria-pressed={meId ? ids.includes(meId) : false}
                className={`rounded-full px-2 py-0.5 text-xs ring-1 ring-inset ${
                  meId && ids.includes(meId)
                    ? "bg-indigo-50 ring-indigo-300 dark:bg-indigo-950 dark:ring-indigo-700"
                    : "ring-zinc-200 hover:bg-zinc-100 dark:ring-zinc-700 dark:hover:bg-zinc-800"
                }`}
              >
                {emoji} {ids.length}
              </button>
            ))}
          </div>
        )}
      </div>
      {grouped && (
        <time
          className="absolute top-1.5 left-2 hidden text-[10px] text-zinc-400 group-hover:block"
          dateTime={m.createdAt}
        >
          {fmtTime(m.createdAt)}
        </time>
      )}
      {!m.deleted && !editing && (
        <div className="absolute -top-3 right-2 hidden items-center gap-0.5 rounded-lg bg-white p-0.5 shadow ring-1 ring-zinc-200 group-focus-within:flex group-hover:flex dark:bg-zinc-900 dark:ring-zinc-700">
          {picker ? (
            REACTIONS.map((e) => (
              <button
                key={e}
                className="rounded p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                aria-label={`React ${e}`}
                onClick={() => {
                  onReact(m.id, e);
                  setPicker(false);
                }}
              >
                {e}
              </button>
            ))
          ) : (
            <>
              <IconButton label="Add reaction" onClick={() => setPicker(true)}>
                ☺
              </IconButton>
              {mine && (
                <IconButton label="Edit message" onClick={() => setEditing(true)}>
                  ✎
                </IconButton>
              )}
              {canDelete && (
                <IconButton label="Delete message" onClick={() => onDelete(m.id)}>
                  🗑
                </IconButton>
              )}
            </>
          )}
        </div>
      )}
    </li>
  );
}

function IconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      aria-label={label}
      title={label}
      onClick={onClick}
      className="rounded px-1.5 py-1 text-sm text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-white"
    >
      {children}
    </button>
  );
}

function EditBox({
  initial,
  onSave,
  onCancel,
}: {
  initial: string;
  onSave: (t: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initial);
  return (
    <div className="mt-1">
      <textarea
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (text.trim()) void onSave(text);
          }
        }}
        rows={2}
        className={inputClass}
        aria-label="Edited text"
      />
      <p className="mt-1 text-xs text-zinc-500">Enter to save · Esc to cancel</p>
    </div>
  );
}

/** Renders URLs as links. React escapes all text, so user input can never inject HTML. */
function Linkified({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g);
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <a
            key={i}
            href={p}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="text-indigo-600 underline dark:text-indigo-400"
          >
            {p}
          </a>
        ) : (
          p
        ),
      )}
    </>
  );
}

// ---- composer ---------------------------------------------------------------

function Composer({
  disabled,
  typing,
  onSend,
  onTyping,
}: {
  disabled: boolean;
  typing: Guest[];
  onSend: (t: string) => void;
  onTyping: () => void;
}) {
  const [text, setText] = useState("");
  const lastTyping = useRef(0);

  const submit = () => {
    const t = text.trim();
    if (!t || disabled) return;
    onSend(t);
    setText("");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="border-t border-zinc-200 px-4 pt-1 pb-4 dark:border-zinc-800">
      <p className="h-5 text-xs text-zinc-500" aria-live="polite">
        {typing.length === 1 && `${typing[0]!.name} is typing…`}
        {typing.length === 2 && `${typing[0]!.name} and ${typing[1]!.name} are typing…`}
        {typing.length > 2 && "Several people are typing…"}
      </p>
      <div className="flex items-end gap-2">
        <textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const now = Date.now();
            if (now - lastTyping.current > 1500) {
              lastTyping.current = now;
              onTyping();
            }
          }}
          onKeyDown={onKeyDown}
          rows={Math.min(6, text.split("\n").length)}
          maxLength={2000}
          placeholder={disabled ? "Connecting…" : "Write a message"}
          aria-label="Message"
          className={`${inputClass} resize-none`}
        />
        <Button onClick={submit} disabled={disabled || !text.trim()}>
          Send
        </Button>
      </div>
    </div>
  );
}

// ---- name prompt & stats ----------------------------------------------------

function NamePrompt() {
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = new FormData(e.currentTarget).get("name");
    try {
      identityStore.write(await api<Identity>("/guests", { body: { name } }));
    } catch (err) {
      setError(errorMessage(err));
    }
  }
  return (
    <Modal title="What should people call you?">
      <form onSubmit={(e) => void submit(e)} className="space-y-3">
        <input
          name="name"
          required
          maxLength={32}
          autoFocus
          placeholder="Your name"
          className={inputClass}
          aria-label="Your name"
        />
        {error && <p className="text-sm text-red-600">{error}</p>}
        <Button type="submit" className="w-full">
          Join the room
        </Button>
        <p className="text-xs text-zinc-500">
          No account needed. Your name is remembered on this device.
        </p>
      </form>
    </Modal>
  );
}

function StatsPanel({ slug, onClose }: { slug: string; onClose: () => void }) {
  const [stats, setStats] = useState<Stats | null>(null);
  useEffect(() => {
    void api<Stats>(`/rooms/${slug}/stats`).then(setStats);
  }, [slug]);
  const max = Math.max(1, ...(stats?.perHour.map((h) => h.count) ?? [1]));

  return (
    <aside
      className="w-72 shrink-0 overflow-y-auto border-l border-zinc-200 p-4 dark:border-zinc-800"
      aria-label="Room stats"
    >
      <div className="mb-4 flex items-center justify-between">
        <h2 className="font-semibold">Room stats</h2>
        <Button variant="ghost" onClick={onClose} aria-label="Close stats">
          ✕
        </Button>
      </div>
      {!stats ? (
        <p className="text-sm text-zinc-500">Loading…</p>
      ) : (
        <div className="space-y-6 text-sm">
          <div className="grid grid-cols-2 gap-2">
            <Tile label="Messages" value={stats.totals.messages} />
            <Tile label="People" value={stats.totals.participants} />
          </div>
          <section>
            <h3 className="mb-2 text-xs font-medium text-zinc-500">Last 24 hours</h3>
            <div
              className="flex h-16 items-end gap-[2px]"
              role="img"
              aria-label="Messages per hour, last 24 hours"
            >
              {stats.perHour.map((h) => (
                <div
                  key={h.hour}
                  title={`${fmtTime(h.hour)}: ${h.count}`}
                  className="flex-1 rounded-t-sm bg-indigo-500/80"
                  style={{ height: `${Math.max(h.count ? 6 : 2, (h.count / max) * 100)}%` }}
                />
              ))}
            </div>
          </section>
          <section>
            <h3 className="mb-2 text-xs font-medium text-zinc-500">Most active</h3>
            <ul className="space-y-2">
              {stats.topAuthors.map((a) => (
                <li key={a.id} className="flex items-center gap-2">
                  <Avatar guest={a} size="sm" />
                  <span className="flex-1 truncate">{a.name}</span>
                  <span className="text-zinc-500 tabular-nums">{a.count}</span>
                </li>
              ))}
            </ul>
          </section>
          {stats.reactions.length > 0 && (
            <section>
              <h3 className="mb-2 text-xs font-medium text-zinc-500">Reactions</h3>
              <p className="flex flex-wrap gap-2">
                {stats.reactions.map((r) => (
                  <span
                    key={r.emoji}
                    className="rounded-full px-2 py-0.5 ring-1 ring-zinc-200 dark:ring-zinc-700"
                  >
                    {r.emoji} {r.count}
                  </span>
                ))}
              </p>
            </section>
          )}
          <p className="text-xs text-zinc-400">
            Computed by a single MongoDB aggregation pipeline.
          </p>
        </div>
      )}
    </aside>
  );
}

function Tile({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg p-3 ring-1 ring-zinc-200 dark:ring-zinc-800">
      <p className="text-xs text-zinc-500">{label}</p>
      <p className="text-xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}
