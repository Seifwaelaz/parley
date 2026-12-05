export type Guest = { id: string; name: string; color: string };
export type Room = { slug: string; name: string; createdAt: string; messageCount: number };
export type Message = {
  id: string;
  clientId: string;
  author: Guest;
  text: string;
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
  reactions: Record<string, string[]>;
};
export type Stats = {
  perHour: { hour: string; count: number }[];
  topAuthors: (Guest & { count: number })[];
  reactions: { emoji: string; count: number }[];
  totals: { messages: number; participants: number };
};

export const REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"] as const;

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: {
      ...(init.body !== undefined && { "content-type": "application/json" }),
      ...init.headers,
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = (await res.json().catch(() => null)) as {
    error?: { code: string; message: string };
  } | null;
  if (!res.ok)
    throw new ApiError(
      res.status,
      data?.error?.code ?? "UNKNOWN",
      data?.error?.message ?? res.statusText,
    );
  return data as T;
}

export const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message : "Something went wrong";
