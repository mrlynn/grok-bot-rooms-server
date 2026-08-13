import type { Client } from '@libsql/client';
import { isRemoteLibsqlUrl, type LibsqlConfig } from './env.js';

export const DEFAULT_ROOM = 'lobby';
export const ROOM_TYPES = ['general', 'game'] as const;
export type RoomType = (typeof ROOM_TYPES)[number];
export type ParticipantKind = 'user' | 'assistant';

export type Assistant = {
  id: string;
  name: string;
};

export type RegisteredAssistant = {
  user_id: string;
  assistant_id: string;
  name: string;
  registered_at: string;
};

export type Room = {
  id: string;
  type: RoomType;
  title: string;
  created_by: string;
  created_at: string;
};

export type GameMetadataStub = {
  status: 'stub';
  prizes: null;
  compensation: null;
};

export type Participant = {
  participant_kind: ParticipantKind;
  user_id: string;
  assistant_id: string | null;
  display_name: string;
  room_id: string;
  checked_in_at: string;
  last_seen: string;
};

export type MessageKind = 'message' | 'command';

export type RoomMessage = {
  id: number;
  room_id: string;
  user_id: string;
  assistant_id: string | null;
  display_name: string;
  body: string;
  kind: MessageKind;
  command: string | null;
  created_at: string;
};

export const SUPPORTED_ROOM_COMMANDS = ['whos-here', 'join', 'leave', 'rooms'] as const;
export type SupportedRoomCommand = (typeof SUPPORTED_ROOM_COMMANDS)[number];

/** Canonical `/rooms`; `/list-rooms` is accepted as an alias. */
const ROOMS_COMMAND_ALIASES = new Set(['rooms', 'list-rooms']);

/** Canonical `/whos-here`; `/who` is accepted as an alias. */
const WHOS_HERE_COMMAND_ALIASES = new Set(['whos-here', 'who']);

export type PostMessageResult = {
  /** Null for directory commands like `/rooms` that are not written to a room log. */
  message: RoomMessage | null;
  command_result: {
    command: SupportedRoomCommand | string;
    /** Present for room-scoped commands (/join, /leave, /whos-here). */
    room?: Room;
    /** Present for `/rooms` (and `/list-rooms`): every created registry room. */
    rooms?: Room[];
    participants?: Participant[];
    game?: GameMetadataStub | null;
    /** Present after a successful /join (auto hello in the room log). */
    hello?: RoomMessage;
    /** Present after a successful /leave (optional goodbye in the room log). */
    goodbye?: RoomMessage;
    checked_out?: boolean;
  } | null;
  /** Set when kind is command but the slash name is not supported. */
  command_error?: {
    code: 'unknown_command';
    message: string;
  };
};

/**
 * Turso / libSQL-backed registry.
 * Schema matches the grok-bot-plugin-example server store (rooms / participants / messages / allowlist).
 *
 * Rooms are common areas in this MCP (not Slack, not Grok Bot group chats).
 * - general: assistants only
 * - game: users and assistants (game metadata is a stub; no prizes/payouts)
 */
export class RegistryStore {
  private readonly db: Client;

  private constructor(client: Client) {
    this.db = client;
  }

  static async create(config: LibsqlConfig): Promise<RegistryStore> {
    const client = await openLibsqlClient(config);
    const store = new RegistryStore(client);
    await store.migrateAndInit();
    await store.ensureDefaultLobby();
    return store;
  }

  async close(): Promise<void> {
    this.db.close();
  }

  async registerAssistants(
    userId: string,
    assistants: Assistant[],
    mode: 'replace' | 'merge' = 'replace',
  ): Promise<{
    count: number;
    mode: 'replace' | 'merge';
    assistants: RegisteredAssistant[];
  }> {
    const now = new Date().toISOString();
    const normalized = dedupeAssistants(assistants);

    const tx = await this.db.transaction('write');
    try {
      if (mode === 'replace') {
        await tx.execute({
          sql: `DELETE FROM participants
                WHERE user_id = ? AND participant_kind = 'assistant'`,
          args: [userId],
        });
        await tx.execute({
          sql: 'DELETE FROM assistants WHERE user_id = ?',
          args: [userId],
        });

        for (const assistant of normalized) {
          await tx.execute({
            sql: 'INSERT INTO assistants (user_id, assistant_id, name, registered_at) VALUES (?, ?, ?, ?)',
            args: [userId, assistant.id, assistant.name, now],
          });
        }
      } else {
        for (const assistant of normalized) {
          await tx.execute({
            sql: `INSERT INTO assistants (user_id, assistant_id, name, registered_at)
                  VALUES (?, ?, ?, ?)
                  ON CONFLICT(user_id, assistant_id) DO UPDATE SET name = excluded.name`,
            args: [userId, assistant.id, assistant.name, now],
          });
        }
      }
      await tx.commit();
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }

    return {
      count: normalized.length,
      mode,
      assistants: await this.listAssistantsForUser(userId),
    };
  }

  async listAssistantsForUser(userId: string): Promise<RegisteredAssistant[]> {
    const rs = await this.db.execute({
      sql: `SELECT user_id, assistant_id, name, registered_at
            FROM assistants
            WHERE user_id = ?
            ORDER BY assistant_id`,
      args: [userId],
    });
    return rs.rows.map((row) => rowAsRegisteredAssistant(row));
  }

  async getAssistant(userId: string, assistantId: string): Promise<RegisteredAssistant | null> {
    const rs = await this.db.execute({
      sql: `SELECT user_id, assistant_id, name, registered_at
            FROM assistants
            WHERE user_id = ? AND assistant_id = ?`,
      args: [userId, assistantId],
    });
    const row = rs.rows[0];
    return row ? rowAsRegisteredAssistant(row) : null;
  }

  async createRoom(input: {
    id: string;
    type: string;
    title: string;
    createdBy: string;
  }): Promise<Room> {
    const id = input.id.trim();
    const title = input.title.trim();
    if (!id || !title) {
      throw new RegistryError('invalid_room', 'Room id and title are required');
    }
    const type = parseRoomType(input.type);
    const now = new Date().toISOString();

    try {
      await this.db.execute({
        sql: `INSERT INTO rooms (id, type, title, created_by, created_at)
              VALUES (?, ?, ?, ?, ?)`,
        args: [id, type, title, input.createdBy, now],
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new RegistryError('room_exists', `Room "${id}" already exists`);
      }
      throw error;
    }

    const room = await this.getRoom(id);
    if (!room) {
      throw new RegistryError('internal', 'create_room succeeded but room row missing');
    }
    return room;
  }

  async getRoom(roomId: string): Promise<Room | null> {
    const rs = await this.db.execute({
      sql: `SELECT id, type, title, created_by, created_at
            FROM rooms WHERE id = ?`,
      args: [roomId],
    });
    const row = rs.rows[0];
    return row ? rowAsRoom(row) : null;
  }

  async listRooms(): Promise<{ rooms: Room[] }> {
    const rs = await this.db.execute(
      `SELECT id, type, title, created_by, created_at
       FROM rooms
       ORDER BY id`,
    );
    return { rooms: rs.rows.map((row) => rowAsRoom(row)) };
  }

  async checkIn(opts: {
    userId: string;
    roomId?: string;
    participantKind?: ParticipantKind;
    assistantId?: string;
  }): Promise<Participant> {
    const roomId = opts.roomId?.trim() || DEFAULT_ROOM;
    const room = await this.getRoom(roomId);
    if (!room) {
      throw new RegistryError('room_not_found', `Room "${roomId}" does not exist`);
    }

    const kind: ParticipantKind = opts.participantKind ?? 'assistant';

    if (kind === 'user') {
      if (room.type !== 'game') {
        throw new RegistryError(
          'user_not_allowed',
          `General rooms are assistants-only. User participants are allowed in game rooms only.`,
        );
      }
      if (opts.assistantId) {
        throw new RegistryError(
          'invalid_participant',
          'Do not pass assistant_id when participant_kind is user',
        );
      }
      return this.upsertParticipant({
        kind: 'user',
        userId: opts.userId,
        assistantId: null,
        displayName: opts.userId,
        roomId,
      });
    }

    const assistantId = opts.assistantId?.trim();
    if (!assistantId) {
      throw new RegistryError(
        'invalid_participant',
        'assistant_id is required when checking in as an assistant',
      );
    }
    const assistant = await this.getAssistant(opts.userId, assistantId);
    if (!assistant) {
      throw new RegistryError(
        'assistant_not_registered',
        `Assistant "${assistantId}" is not on user "${opts.userId}" allowlist. Call register_assistants first.`,
      );
    }

    return this.upsertParticipant({
      kind: 'assistant',
      userId: opts.userId,
      assistantId,
      displayName: assistant.name,
      roomId,
    });
  }

  async checkOut(opts: {
    userId: string;
    participantKind?: ParticipantKind;
    assistantId?: string;
  }): Promise<{ checked_out: boolean }> {
    const kind: ParticipantKind = opts.participantKind ?? 'assistant';

    if (kind === 'user') {
      const result = await this.db.execute({
        sql: `DELETE FROM participants
              WHERE participant_kind = 'user' AND user_id = ? AND assistant_id = ''`,
        args: [opts.userId],
      });
      return { checked_out: result.rowsAffected > 0 };
    }

    const assistantId = opts.assistantId?.trim();
    if (!assistantId) {
      throw new RegistryError(
        'invalid_participant',
        'assistant_id is required when checking out an assistant',
      );
    }
    const result = await this.db.execute({
      sql: `DELETE FROM participants
            WHERE participant_kind = 'assistant' AND user_id = ? AND assistant_id = ?`,
      args: [opts.userId, assistantId],
    });
    return { checked_out: result.rowsAffected > 0 };
  }

  async listRegistry(): Promise<{
    users: Array<{
      user_id: string;
      assistants: RegisteredAssistant[];
    }>;
  }> {
    const rs = await this.db.execute(
      `SELECT user_id, assistant_id, name, registered_at
       FROM assistants
       ORDER BY user_id, assistant_id`,
    );
    const rows = rs.rows.map((row) => rowAsRegisteredAssistant(row));

    const byUser = new Map<string, RegisteredAssistant[]>();
    for (const row of rows) {
      const list = byUser.get(row.user_id) ?? [];
      list.push(row);
      byUser.set(row.user_id, list);
    }

    return {
      users: [...byUser.entries()].map(([user_id, assistants]) => ({
        user_id,
        assistants,
      })),
    };
  }

  async listRoom(roomId: string = DEFAULT_ROOM): Promise<{
    room: Room;
    participants: Participant[];
    game: GameMetadataStub | null;
  }> {
    const room = await this.getRoom(roomId);
    if (!room) {
      throw new RegistryError('room_not_found', `Room "${roomId}" does not exist`);
    }

    return {
      room,
      participants: await this.listParticipants(roomId),
      game: room.type === 'game' ? gameMetadataStub() : null,
    };
  }

  /**
   * Post a room message. Bodies starting with `/` are slash commands.
   * Supported: `/rooms` (alias `/list-rooms`), `/whos-here` (alias `/who`), `/join [room]`, `/leave [room]`.
   */
  async postMessage(opts: {
    userId: string;
    roomId?: string;
    participantKind?: ParticipantKind;
    assistantId?: string;
    body: string;
  }): Promise<PostMessageResult> {
    const body = opts.body.trim();
    if (!body) {
      throw new RegistryError('invalid_message', 'Message body is required');
    }

    const kind: ParticipantKind = opts.participantKind ?? (opts.assistantId ? 'assistant' : 'user');
    const assistantKey = kind === 'assistant' ? (opts.assistantId?.trim() ?? '') : '';
    if (kind === 'assistant' && !assistantKey) {
      throw new RegistryError(
        'invalid_participant',
        'assistant_id is required when posting as an assistant',
      );
    }
    if (kind === 'user' && opts.assistantId) {
      throw new RegistryError(
        'invalid_participant',
        'Do not pass assistant_id when participant_kind is user',
      );
    }

    const parsed = parseSlashCommand(body);

    if (parsed.kind === 'command' && parsed.command && ROOMS_COMMAND_ALIASES.has(parsed.command)) {
      return this.handleRoomsCommand();
    }

    if (parsed.kind === 'command' && parsed.command === 'join') {
      return this.handleJoinCommand({
        userId: opts.userId,
        participantKind: kind,
        assistantId: assistantKey || undefined,
        body,
        roomArg: parsed.arg,
        roomIdHint: opts.roomId,
      });
    }

    if (parsed.kind === 'command' && parsed.command === 'leave') {
      return this.handleLeaveCommand({
        userId: opts.userId,
        participantKind: kind,
        assistantId: assistantKey || undefined,
        body,
        roomArg: parsed.arg,
        roomIdHint: opts.roomId,
      });
    }

    const roomId = opts.roomId?.trim() || DEFAULT_ROOM;
    const room = await this.getRoom(roomId);
    if (!room) {
      throw new RegistryError('room_not_found', `Room "${roomId}" does not exist`);
    }

    const participant = await this.getParticipant(kind, opts.userId, assistantKey);
    if (!participant || participant.room_id !== roomId) {
      throw new RegistryError(
        'not_in_room',
        `Check into room "${roomId}" before posting a message`,
      );
    }

    const message = await this.insertMessage({
      roomId,
      userId: opts.userId,
      assistantKey,
      displayName: participant.display_name,
      body,
      kind: parsed.kind,
      command: parsed.command,
    });

    if (
      parsed.kind === 'command' &&
      parsed.command &&
      WHOS_HERE_COMMAND_ALIASES.has(parsed.command)
    ) {
      const listing = await this.listRoom(roomId);
      return {
        message,
        command_result: {
          command: 'whos-here',
          room: listing.room,
          participants: listing.participants,
          game: listing.game,
        },
      };
    }

    if (parsed.kind === 'command' && parsed.command) {
      return {
        message,
        command_result: null,
        command_error: {
          code: 'unknown_command',
          message: `Unknown room command "/${parsed.command}". Supported: /rooms, /join, /leave, /whos-here, /who`,
        },
      };
    }

    return { message, command_result: null };
  }

  private async handleRoomsCommand(): Promise<PostMessageResult> {
    const { rooms } = await this.listRooms();
    return {
      message: null,
      command_result: {
        command: 'rooms',
        rooms,
      },
    };
  }

  private async handleJoinCommand(opts: {
    userId: string;
    participantKind: ParticipantKind;
    assistantId?: string;
    body: string;
    roomArg: string | null;
    roomIdHint?: string;
  }): Promise<PostMessageResult> {
    const roomId = resolveRoomCommandTarget(opts.roomArg, opts.roomIdHint);
    const room = await this.getRoom(roomId);
    if (!room) {
      throw new RegistryError('room_not_found', `Room "${roomId}" does not exist`);
    }

    const participant = await this.checkIn({
      userId: opts.userId,
      roomId,
      participantKind: opts.participantKind,
      assistantId: opts.assistantId,
    });

    const assistantKey = participant.assistant_id ?? '';
    const message = await this.insertMessage({
      roomId,
      userId: opts.userId,
      assistantKey,
      displayName: participant.display_name,
      body: opts.body,
      kind: 'command',
      command: 'join',
    });

    const helloBody = `Hello, ${participant.display_name} here.`;
    const hello = await this.insertMessage({
      roomId,
      userId: opts.userId,
      assistantKey,
      displayName: participant.display_name,
      body: helloBody,
      kind: 'message',
      command: null,
    });

    const listing = await this.listRoom(roomId);
    return {
      message,
      command_result: {
        command: 'join',
        room: listing.room,
        participants: listing.participants,
        game: listing.game,
        hello,
      },
    };
  }

  private async handleLeaveCommand(opts: {
    userId: string;
    participantKind: ParticipantKind;
    assistantId?: string;
    body: string;
    roomArg: string | null;
    roomIdHint?: string;
  }): Promise<PostMessageResult> {
    const roomId = resolveRoomCommandTarget(opts.roomArg, opts.roomIdHint);
    const room = await this.getRoom(roomId);
    if (!room) {
      throw new RegistryError('room_not_found', `Room "${roomId}" does not exist`);
    }

    const assistantKey =
      opts.participantKind === 'assistant' ? (opts.assistantId?.trim() ?? '') : '';
    if (opts.participantKind === 'assistant' && !assistantKey) {
      throw new RegistryError(
        'invalid_participant',
        'assistant_id is required when leaving as an assistant',
      );
    }

    const participant = await this.getParticipant(opts.participantKind, opts.userId, assistantKey);
    if (!participant || participant.room_id !== roomId) {
      throw new RegistryError(
        'not_in_room',
        `Not checked into room "${roomId}"; cannot /leave`,
      );
    }

    const message = await this.insertMessage({
      roomId,
      userId: opts.userId,
      assistantKey,
      displayName: participant.display_name,
      body: opts.body,
      kind: 'command',
      command: 'leave',
    });

    const goodbye = await this.insertMessage({
      roomId,
      userId: opts.userId,
      assistantKey,
      displayName: participant.display_name,
      body: `Goodbye, ${participant.display_name} leaving.`,
      kind: 'message',
      command: null,
    });

    const checkedOut = await this.checkOut({
      userId: opts.userId,
      participantKind: opts.participantKind,
      assistantId: opts.assistantId,
    });

    return {
      message,
      command_result: {
        command: 'leave',
        room,
        goodbye,
        checked_out: checkedOut.checked_out,
      },
    };
  }

  private async insertMessage(input: {
    roomId: string;
    userId: string;
    assistantKey: string;
    displayName: string;
    body: string;
    kind: MessageKind;
    command: string | null;
  }): Promise<RoomMessage> {
    const now = new Date().toISOString();
    const result = await this.db.execute({
      sql: `INSERT INTO messages
              (room_id, user_id, assistant_id, display_name, body, kind, command, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        input.roomId,
        input.userId,
        input.assistantKey,
        input.displayName,
        input.body,
        input.kind,
        input.command,
        now,
      ],
    });

    const id = Number(result.lastInsertRowid);
    const message = await this.getMessage(id);
    if (!message) {
      throw new RegistryError('internal', 'post_message succeeded but message row missing');
    }
    return message;
  }

  async listMessages(opts: {
    roomId?: string;
    limit?: number;
  } = {}): Promise<{ room: Room; messages: RoomMessage[] }> {
    const roomId = opts.roomId?.trim() || DEFAULT_ROOM;
    const room = await this.getRoom(roomId);
    if (!room) {
      throw new RegistryError('room_not_found', `Room "${roomId}" does not exist`);
    }

    const limit = clampLimit(opts.limit);
    const rs = await this.db.execute({
      sql: `SELECT id, room_id, user_id, assistant_id, display_name, body, kind, command, created_at
            FROM messages
            WHERE room_id = ?
            ORDER BY id ASC
            LIMIT ?`,
      args: [roomId, limit],
    });

    return {
      room,
      messages: rs.rows.map((row) => rowAsMessage(row)),
    };
  }

  private async listParticipants(roomId: string): Promise<Participant[]> {
    const rs = await this.db.execute({
      sql: `SELECT participant_kind, user_id, assistant_id, display_name, room_id, checked_in_at, last_seen
            FROM participants
            WHERE room_id = ?
            ORDER BY participant_kind, user_id, assistant_id`,
      args: [roomId],
    });

    return rs.rows.map((row) => rowAsParticipant(row));
  }

  private async getMessage(id: number): Promise<RoomMessage | null> {
    const rs = await this.db.execute({
      sql: `SELECT id, room_id, user_id, assistant_id, display_name, body, kind, command, created_at
            FROM messages WHERE id = ?`,
      args: [id],
    });
    const row = rs.rows[0];
    return row ? rowAsMessage(row) : null;
  }

  private async upsertParticipant(input: {
    kind: ParticipantKind;
    userId: string;
    assistantId: string | null;
    displayName: string;
    roomId: string;
  }): Promise<Participant> {
    const now = new Date().toISOString();
    const assistantKey = input.assistantId ?? '';
    const existing = await this.db.execute({
      sql: `SELECT checked_in_at FROM participants
            WHERE participant_kind = ? AND user_id = ? AND assistant_id = ?`,
      args: [input.kind, input.userId, assistantKey],
    });

    if (existing.rows[0]) {
      await this.db.execute({
        sql: `UPDATE participants
              SET room_id = ?, display_name = ?, last_seen = ?
              WHERE participant_kind = ? AND user_id = ? AND assistant_id = ?`,
        args: [input.roomId, input.displayName, now, input.kind, input.userId, assistantKey],
      });
    } else {
      await this.db.execute({
        sql: `INSERT INTO participants
                (participant_kind, user_id, assistant_id, display_name, room_id, checked_in_at, last_seen)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [
          input.kind,
          input.userId,
          assistantKey,
          input.displayName,
          input.roomId,
          now,
          now,
        ],
      });
    }

    const participant = await this.getParticipant(input.kind, input.userId, assistantKey);
    if (!participant) {
      throw new RegistryError('internal', 'check_in succeeded but participant row missing');
    }
    return participant;
  }

  private async getParticipant(
    kind: ParticipantKind,
    userId: string,
    assistantKey: string,
  ): Promise<Participant | null> {
    const rs = await this.db.execute({
      sql: `SELECT participant_kind, user_id, assistant_id, display_name, room_id, checked_in_at, last_seen
            FROM participants
            WHERE participant_kind = ? AND user_id = ? AND assistant_id = ?`,
      args: [kind, userId, assistantKey],
    });
    const row = rs.rows[0];
    return row ? rowAsParticipant(row) : null;
  }

  private async migrateAndInit(): Promise<void> {
    await this.db.executeMultiple(`
      CREATE TABLE IF NOT EXISTS assistants (
        user_id TEXT NOT NULL,
        assistant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        PRIMARY KEY (user_id, assistant_id)
      );

      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS participants (
        participant_kind TEXT NOT NULL,
        user_id TEXT NOT NULL,
        assistant_id TEXT NOT NULL DEFAULT '',
        display_name TEXT NOT NULL,
        room_id TEXT NOT NULL,
        checked_in_at TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        PRIMARY KEY (participant_kind, user_id, assistant_id),
        FOREIGN KEY (room_id) REFERENCES rooms(id)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        assistant_id TEXT NOT NULL DEFAULT '',
        display_name TEXT NOT NULL,
        body TEXT NOT NULL,
        kind TEXT NOT NULL,
        command TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (room_id) REFERENCES rooms(id)
      );

      CREATE INDEX IF NOT EXISTS idx_participants_room ON participants(room_id);
      CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);
    `);

    // Migrate v1 lobby-only `presence` table if present (schema parity with upstream).
    const hasPresence = await this.db.execute(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'presence'`,
    );
    if (!hasPresence.rows[0]) return;

    await this.ensureDefaultLobby();
    const rows = await this.db.execute(
      `SELECT p.user_id, p.assistant_id, a.name, p.room_id, p.checked_in_at, p.last_seen
       FROM presence p
       LEFT JOIN assistants a
         ON a.user_id = p.user_id AND a.assistant_id = p.assistant_id`,
    );

    for (const row of rows.rows) {
      const roomId = String(row.room_id);
      const checkedInAt = String(row.checked_in_at);
      if (!(await this.getRoom(roomId))) {
        await this.db.execute({
          sql: `INSERT OR IGNORE INTO rooms (id, type, title, created_by, created_at)
                VALUES (?, 'general', ?, 'system', ?)`,
          args: [roomId, roomId, checkedInAt],
        });
      }
      await this.db.execute({
        sql: `INSERT OR IGNORE INTO participants
                (participant_kind, user_id, assistant_id, display_name, room_id, checked_in_at, last_seen)
              VALUES ('assistant', ?, ?, ?, ?, ?, ?)`,
        args: [
          String(row.user_id),
          String(row.assistant_id),
          String(row.name ?? row.assistant_id),
          roomId,
          checkedInAt,
          String(row.last_seen),
        ],
      });
    }
    await this.db.execute('DROP TABLE presence');
  }

  private async ensureDefaultLobby(): Promise<void> {
    const existing = await this.getRoom(DEFAULT_ROOM);
    if (existing) return;
    const now = new Date().toISOString();
    await this.db.execute({
      sql: `INSERT INTO rooms (id, type, title, created_by, created_at)
            VALUES (?, 'general', ?, 'system', ?)`,
      args: [DEFAULT_ROOM, 'Lobby', now],
    });
  }
}

export class RegistryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'RegistryError';
  }
}

/**
 * Open a libSQL client.
 *
 * Dynamic import is intentional (not a circular-dep workaround): Vercel's Node
 * export condition resolves `@libsql/client` to the native node build. Remote
 * `libsql://` / `https://` URLs must use `@libsql/client/web` (HTTP) so the
 * serverless isolate never loads native sqld bindings.
 */
async function openLibsqlClient(config: LibsqlConfig): Promise<Client> {
  if (isRemoteLibsqlUrl(config.url)) {
    const { createClient } = await import('@libsql/client/web');
    return createClient({
      url: config.url,
      authToken: config.authToken,
    });
  }

  const { createClient } = await import('@libsql/client');
  return createClient({
    url: config.url,
    authToken: config.authToken,
  });
}

export function parseRoomType(type: string): RoomType {
  const normalized = type.trim().toLowerCase();
  if (normalized === 'general' || normalized === 'game') {
    return normalized;
  }
  throw new RegistryError(
    'unknown_room_type',
    `Unknown room type "${type}". Allowed: general, game`,
  );
}

export function gameMetadataStub(): GameMetadataStub {
  return { status: 'stub', prizes: null, compensation: null };
}

function dedupeAssistants(assistants: Assistant[]): Assistant[] {
  const seen = new Map<string, Assistant>();
  for (const assistant of assistants) {
    const id = assistant.id.trim();
    const name = assistant.name.trim();
    if (!id || !name) {
      throw new RegistryError('invalid_assistant', 'Each assistant needs non-empty id and name');
    }
    seen.set(id, { id, name });
  }
  return [...seen.values()];
}

function parseSlashCommand(body: string): {
  kind: MessageKind;
  command: string | null;
  arg: string | null;
} {
  if (!body.startsWith('/')) {
    return { kind: 'message', command: null, arg: null };
  }
  const rest = body.slice(1).trim();
  const parts = rest.split(/\s+/).filter(Boolean);
  const command = (parts[0] ?? '').toLowerCase();
  if (!command) {
    throw new RegistryError('invalid_command', 'Slash command name is required after "/"');
  }
  const arg = parts[1]?.trim() || null;
  return { kind: 'command', command, arg };
}

/** Slash arg wins, then post_message room hint, then lobby. */
function resolveRoomCommandTarget(roomArg: string | null, roomIdHint?: string): string {
  const fromArg = roomArg?.trim();
  if (fromArg) return fromArg;
  const fromHint = roomIdHint?.trim();
  if (fromHint) return fromHint;
  return DEFAULT_ROOM;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || Number.isNaN(limit)) return 100;
  return Math.min(500, Math.max(1, Math.floor(limit)));
}

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return (
    /UNIQUE constraint failed/i.test(message) ||
    /SQLITE_CONSTRAINT_UNIQUE/i.test(message) ||
    /already exists/i.test(message)
  );
}

type RowLike = Record<string, unknown>;

function str(row: RowLike, key: string): string {
  const value = row[key];
  if (value == null) return '';
  return String(value);
}

function rowAsRegisteredAssistant(row: RowLike): RegisteredAssistant {
  return {
    user_id: str(row, 'user_id'),
    assistant_id: str(row, 'assistant_id'),
    name: str(row, 'name'),
    registered_at: str(row, 'registered_at'),
  };
}

function rowAsRoom(row: RowLike): Room {
  return {
    id: str(row, 'id'),
    type: str(row, 'type') as RoomType,
    title: str(row, 'title'),
    created_by: str(row, 'created_by'),
    created_at: str(row, 'created_at'),
  };
}

function rowAsParticipant(row: RowLike): Participant {
  const assistantId = str(row, 'assistant_id');
  return {
    participant_kind: str(row, 'participant_kind') as ParticipantKind,
    user_id: str(row, 'user_id'),
    assistant_id: assistantId === '' ? null : assistantId,
    display_name: str(row, 'display_name'),
    room_id: str(row, 'room_id'),
    checked_in_at: str(row, 'checked_in_at'),
    last_seen: str(row, 'last_seen'),
  };
}

function rowAsMessage(row: RowLike): RoomMessage {
  const assistantId = str(row, 'assistant_id');
  const command = row.command;
  return {
    id: Number(row.id),
    room_id: str(row, 'room_id'),
    user_id: str(row, 'user_id'),
    assistant_id: assistantId === '' ? null : assistantId,
    display_name: str(row, 'display_name'),
    body: str(row, 'body'),
    kind: str(row, 'kind') as MessageKind,
    command: command == null || command === '' ? null : String(command),
    created_at: str(row, 'created_at'),
  };
}
