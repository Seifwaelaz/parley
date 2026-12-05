import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { api, errorMessage, type Room } from "../lib/api";
import { ownerKeys, recentRooms, rememberRoom } from "../lib/storage";
import { Button, inputClass } from "../components/ui";

export function Home() {
  const navigate = useNavigate();
  const recent = recentRooms.use();
  const [name, setName] = useState("");
  const [join, setJoin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setPending(true);
    try {
      const { room, ownerKey } = await api<{ room: Room; ownerKey: string }>("/rooms", {
        body: { name: name.trim() || "Untitled room" },
      });
      ownerKeys.write({ ...ownerKeys.read(), [room.slug]: ownerKey });
      rememberRoom(room);
      void navigate(`/r/${room.slug}`);
    } catch (err) {
      setError(errorMessage(err));
      setPending(false);
    }
  }

  function goTo(e: FormEvent) {
    e.preventDefault();
    // Accept a full link or just the 8-character code.
    const code = join.trim().match(/([0-9A-Za-z]{8})\/?$/)?.[1];
    if (code) void navigate(`/r/${code}`);
    else setError("That doesn't look like a room link or code");
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center px-4 py-16">
      <p className="text-sm font-semibold tracking-wide text-indigo-600 dark:text-indigo-400">
        PARLEY
      </p>
      <h1 className="mt-2 text-4xl font-bold tracking-tight text-balance">
        Instant chat rooms. Share a link, start talking.
      </h1>
      <p className="mt-4 text-zinc-600 dark:text-zinc-400">
        No sign-up. Pick a name when you join. Rooms disappear after 30 days without messages.
      </p>

      <form onSubmit={(e) => void create(e)} className="mt-10 flex gap-2">
        <input
          aria-label="Room name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name your room, e.g. Weekend plans"
          maxLength={80}
          className={inputClass}
        />
        <Button type="submit" disabled={pending} className="shrink-0">
          {pending ? "Creating…" : "Create room"}
        </Button>
      </form>

      <form onSubmit={goTo} className="mt-3 flex gap-2">
        <input
          aria-label="Room link or code"
          value={join}
          onChange={(e) => setJoin(e.target.value)}
          placeholder="…or paste a room link or code"
          className={inputClass}
        />
        <Button type="submit" variant="secondary" className="shrink-0">
          Join
        </Button>
      </form>
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      {recent.length > 0 && (
        <section className="mt-12">
          <h2 className="text-xs font-semibold tracking-wide text-zinc-500 uppercase">
            Recent rooms
          </h2>
          <ul className="mt-3 divide-y divide-zinc-100 dark:divide-zinc-800">
            {recent.map((r) => (
              <li key={r.slug}>
                <Link
                  to={`/r/${r.slug}`}
                  className="flex items-center justify-between py-2.5 hover:text-indigo-600"
                >
                  <span className="font-medium">{r.name}</span>
                  <span className="font-mono text-xs text-zinc-400">{r.slug}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
