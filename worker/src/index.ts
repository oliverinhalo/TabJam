import type {
  Participant,
  ResolvedSong,
  RoomSettings,
  RoomState,
  TransportState,
} from '@tabjam/shared';
import {
  DEFAULT_SETTINGS,
  DEFAULT_TRANSPORT,
  MAX_CALIBRATION_OFFSET_MS,
  MAX_CAPO_FRET,
  MAX_TRANSPOSE_SEMITONES,
  MIN_CAPO_FRET,
} from '@tabjam/shared';
import { lookupSongsterr } from '../../backend/src/sources/songsterr.js';

interface Env {
  ASSETS: Fetcher;
  ROOMS: DurableObjectNamespace;
  LIBRARY: R2Bucket;
}

interface Connection {
  socket: WebSocket;
  roomId?: string;
  deviceId?: string;
}

const ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const GP_EXTENSIONS = ['.gp', '.gpx', '.gp5', '.gp4', '.gp3'];

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/rooms/')) {
      const roomId = url.pathname.split('/')[3] ?? '';
      return env.ROOMS.get(env.ROOMS.idFromName(roomId)).fetch(request);
    }
    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      const roomId = makeRoomId();
      const roomUrl = `${url.origin}/session/${roomId}`;
      await env.ROOMS.get(env.ROOMS.idFromName(roomId)).fetch(
        new Request(`${url.origin}/room/${roomId}`, { method: 'POST' })
      );
      return json({ roomId, url: roomUrl }, 201);
    }
    if (url.pathname === '/api/health') {
      return json({ status: 'ok' });
    }
    if (url.pathname === '/api/library' && request.method === 'GET') {
      return listLibrary(env.LIBRARY);
    }
    if (url.pathname === '/api/library' && request.method === 'POST') {
      return uploadLibrary(request, env.LIBRARY);
    }
    if (url.pathname.startsWith('/api/library/') && request.method === 'DELETE') {
      const id = url.pathname.split('/')[3];
      const object = await env.LIBRARY.get(keyForId(id));
      if (!object) return json({ error: 'No file in the library with that id.' }, 404);
      await env.LIBRARY.delete(keyForId(id));
      return new Response(null, { status: 204 });
    }
    if (url.pathname.startsWith('/api/tab/') && url.pathname.endsWith('/file')) {
      const id = url.pathname.split('/')[3];
      const object = await env.LIBRARY.get(keyForId(id));
      if (!object) return json({ error: 'No file in the library with that id.' }, 404);
      return new Response(object.body, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `inline; filename="${encodeURIComponent(object.customMetadata?.filename ?? id)}"`,
          'Cache-Control': 'private, max-age=3600',
        },
      });
    }
    if (url.pathname === '/api/songs/resolve' && request.method === 'POST') {
      const body = (await request.json()) as { reference?: string };
      const id = String(body.reference ?? '');
      const object = await env.LIBRARY.get(keyForId(id));
      if (!object) return json({ error: 'No file in the library with that id.' }, 404);
      return json({ song: songFor(id, object.customMetadata?.filename ?? id) });
    }
    if (url.pathname === '/api/songsterr') {
      const reference = url.searchParams.get('q')?.trim() ?? '';
      if (!reference) return json({ error: 'Pass ?q= a Songsterr URL or song id.' }, 400);
      try {
        const meta = await lookupSongsterr(reference);
        return json({ meta, notice: 'Songsterr supplies metadata only. Load a Guitar Pro file from your library to get playable notation.' });
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'Songsterr lookup failed.' }, 502);
      }
    }
    return env.ASSETS.fetch(request);
  },
};

export class Room {
  private readonly connections = new Set<Connection>();
  private state: RoomState | null = null;
  private calibrationTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly ctx: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      await this.load();
      this.state!.roomId = roomIdFromPath(url.pathname);
      const pair = new WebSocketPair();
      const server = pair[1];
      const connection: Connection = { socket: server };
      this.connections.add(connection);
      server.accept();
      server.addEventListener('message', (event) => {
        void this.message(connection, String(event.data));
      });
      server.addEventListener('close', () => {
        void this.disconnect(connection);
      });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    await this.load();
    this.state!.roomId = roomIdFromPath(url.pathname);
    if (request.method === 'POST') return new Response(null, { status: 204 });
    return this.state ? json(this.publicState()) : json({ error: 'No such room.' }, 404);
  }

  private async message(connection: Connection, raw: string): Promise<void> {
    let message: { event?: string; payload?: any; ackId?: number };
    try { message = JSON.parse(raw); } catch { return; }
    const event = message.event;
    const payload = message.payload ?? {};
    await this.load();
    if (!this.state) this.state = newState();

    if (event === 'join') {
      const roomId = String(payload.roomId ?? '').trim();
      const deviceId = String(payload.deviceId ?? '').trim();
      if (!roomId || !deviceId) return this.ack(connection, message.ackId, { ok: false, error: 'roomId and deviceId are required.' });
      connection.roomId = roomId;
      connection.deviceId = deviceId;
      const existing = this.state.participants.find((p) => p.deviceId === deviceId);
      if (existing) { existing.online = true; existing.name = String(payload.name ?? existing.name).slice(0, 40); }
      else this.state.participants.push({ deviceId, name: String(payload.name ?? 'Player').slice(0, 40), connectedAt: Date.now(), online: true, outputLatencyMs: null });
      if (!this.state.audioOutputDeviceIds.length) this.state.audioOutputDeviceIds = [deviceId];
      await this.save();
      this.ack(connection, message.ackId, { ok: true, state: this.publicState() });
      this.broadcast('participants', this.state.participants);
      this.broadcast('audioOutput', { audioOutputDeviceIds: this.state.audioOutputDeviceIds, referenceLatencyMs: this.state.referenceLatencyMs });
      return;
    }
    if (!connection.deviceId || !connection.roomId) return;

    switch (event) {
      case 'rename': {
        const p = this.state.participants.find((x) => x.deviceId === connection.deviceId);
        if (p && String(payload.name).trim()) p.name = String(payload.name).trim().slice(0, 40);
        this.broadcast('participants', this.state.participants); break;
      }
      case 'loadSong':
        if (payload.song?.id) {
          if (this.state.song && this.state.song.id !== payload.song.id) this.state.history = [this.state.song, ...this.state.history.filter((s) => s.id !== this.state!.song!.id)].slice(0, 12);
          this.state.song = payload.song;
          this.state.transport = { ...this.state.transport, isPlaying: false, positionMs: 0, updatedAt: Date.now() };
          await this.save(); this.ack(connection, message.ackId, { ok: true });
          this.broadcast('song', { song: this.state.song, history: this.state.history });
          this.broadcast('transport', this.state.transport);
        } else this.ack(connection, message.ackId, { ok: false, error: 'Invalid song payload.' });
        break;
      case 'play': this.state.transport = transport(this.state, { isPlaying: true, ...(validPosition(payload.positionMs) !== null ? { positionMs: payload.positionMs } : {}) }); await this.save(); this.broadcast('transport', this.state.transport); break;
      case 'pause': this.state.transport = transport(this.state, { isPlaying: false, positionMs: currentPosition(this.state) }); await this.save(); this.broadcast('transport', this.state.transport); break;
      case 'seek': if (validPosition(payload.positionMs) !== null) { this.state.transport = transport(this.state, { positionMs: payload.positionMs }); await this.save(); this.broadcast('transport', this.state.transport); } break;
      case 'positionReport': if (this.state.audioOutputDeviceIds.includes(connection.deviceId) && validPosition(payload.positionMs) !== null) { this.state.transport = transport(this.state, { positionMs: payload.positionMs, isPlaying: Boolean(payload.isPlaying) }); await this.save(); this.broadcast('transport', this.state.transport, connection); } break;
      case 'updateSettings': this.state.settings = { ...this.state.settings, ...sanitizeSettings(payload) }; await this.save(); this.broadcast('settings', this.state.settings); break;
      case 'claimAudioOutput': if (!this.state.audioOutputDeviceIds.includes(connection.deviceId)) this.state.audioOutputDeviceIds.push(connection.deviceId); await this.save(); this.broadcast('audioOutput', { audioOutputDeviceIds: this.state.audioOutputDeviceIds, referenceLatencyMs: this.state.referenceLatencyMs }); break;
      case 'releaseAudioOutput': this.state.audioOutputDeviceIds = this.state.audioOutputDeviceIds.filter((id) => id !== connection.deviceId); if (!this.state.audioOutputDeviceIds.length) this.state.transport = transport(this.state, { isPlaying: false }); await this.save(); this.broadcast('audioOutput', { audioOutputDeviceIds: this.state.audioOutputDeviceIds, referenceLatencyMs: this.state.referenceLatencyMs }); break;
      case 'timeSync': this.ack(connection, message.ackId, { clientSentAt: Number(payload.clientSentAt) || 0, serverTime: Date.now() }); break;
      case 'calibration': {
        const p = this.state.participants.find((x) => x.deviceId === connection.deviceId);
        p!.outputLatencyMs = payload.outputLatencyMs == null ? null : Math.max(0, Math.min(MAX_CALIBRATION_OFFSET_MS, Number(payload.outputLatencyMs)));
        this.recomputeReference(); await this.save(); this.broadcast('participants', this.state.participants); this.broadcast('audioOutput', { audioOutputDeviceIds: this.state.audioOutputDeviceIds, referenceLatencyMs: this.state.referenceLatencyMs }); break;
      }
      case 'announceChirp': this.broadcast('chirpScheduled', { ...payload, fromDeviceId: connection.deviceId }, connection); break;
      case 'chirpHeard': this.broadcast('chirpResult', { ...payload, deviceId: connection.deviceId }); break;
      case 'startCalibrationRound': this.startCalibrationRound(); break;
    }
  }

  private async disconnect(connection: Connection): Promise<void> {
    this.connections.delete(connection);
    await this.load();
    if (!this.state || !connection.deviceId) return;
    const participant = this.state.participants.find((p) => p.deviceId === connection.deviceId);
    if (participant) participant.online = false;
    this.state.audioOutputDeviceIds = this.state.audioOutputDeviceIds.filter((id) => id !== connection.deviceId);
    await this.save();
    this.broadcast('participants', this.state.participants);
    this.broadcast('audioOutput', { audioOutputDeviceIds: this.state.audioOutputDeviceIds, referenceLatencyMs: this.state.referenceLatencyMs });
  }

  private async load(): Promise<void> { if (!this.state) this.state = (await this.ctx.storage.get<RoomState>('state')) ?? newState(); }
  private async save(): Promise<void> { await this.ctx.storage.put('state', this.publicState()); }
  private publicState(): RoomState { return { ...this.state!, participants: this.state!.participants.map((p) => ({ ...p })) }; }
  private ack(connection: Connection, ackId: number | undefined, result: unknown): void { if (ackId !== undefined) connection.socket.send(JSON.stringify({ ackId, result })); }
  private broadcast(event: string, payload: unknown, except?: Connection): void { for (const c of this.connections) if (c !== except && c.socket.readyState === WebSocket.OPEN) c.socket.send(JSON.stringify({ event, payload })); }
  private recomputeReference(): void { const values = this.state!.audioOutputDeviceIds.map((id) => this.state!.participants.find((p) => p.deviceId === id)?.outputLatencyMs).filter((x): x is number => typeof x === 'number'); this.state!.referenceLatencyMs = values.length ? Math.max(...values) : 0; }
  private startCalibrationRound(): void {
    if (this.calibrationTimer || !this.state) return;
    const order = this.state.participants.filter((p) => p.online).map((p) => p.deviceId);
    if (order.length < 2) {
      this.broadcast('notice', { level: 'warn', message: 'A mutual check needs at least two devices in the room.' });
      return;
    }
    const roundId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let turnIndex = 0;
    const next = () => {
      if (turnIndex >= order.length) {
        this.calibrationTimer = null;
        this.recomputeReference();
        this.broadcast('calibrationRound', {
          roundId,
          latencies: this.state!.participants.map((p) => ({ deviceId: p.deviceId, outputLatencyMs: p.outputLatencyMs })),
          referenceLatencyMs: this.state!.referenceLatencyMs,
        });
        return;
      }
      this.broadcast('chirpTurn', { roundId, deviceId: order[turnIndex], turnIndex, totalTurns: order.length });
      turnIndex += 1;
      this.calibrationTimer = setTimeout(next, 3000);
    };
    next();
  }
}

function newState(): RoomState { return { roomId: '', song: null, history: [], transport: { ...DEFAULT_TRANSPORT, updatedAt: Date.now() }, settings: { ...DEFAULT_SETTINGS }, audioOutputDeviceIds: [], referenceLatencyMs: 0, participants: [] }; }
function transport(state: RoomState, patch: Partial<TransportState>): TransportState { return { ...state.transport, ...patch, updatedAt: Date.now() }; }
function currentPosition(state: RoomState): number { return state.transport.isPlaying ? state.transport.positionMs + Math.max(0, Date.now() - state.transport.updatedAt) : state.transport.positionMs; }
function validPosition(value: unknown): number | null { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null; }
function json(value: unknown, status = 200): Response { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }); }
function makeRoomId(): string { const bytes = crypto.getRandomValues(new Uint8Array(8)); return [...bytes].map((b) => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join(''); }
function roomIdFromPath(pathname: string): string { return pathname.split('/').filter(Boolean).pop() ?? ''; }
function keyForId(id: string): string { return `library/${id}`; }
function songFor(id: string, filename: string): ResolvedSong { const base = filename.replace(/\.[^.]+$/, '').trim(); const split = base.match(/^(.*?)\s+-\s+(.*)$/); return { id, title: split?.[2]?.trim() ?? base, artist: split?.[1]?.trim() ?? 'Unknown artist', source: 'library', fileUrl: `/api/tab/${id}/file`, tracks: [], note: filename }; }
async function listLibrary(bucket: R2Bucket): Promise<Response> { const listed = await bucket.list(); const files = listed.objects.map((o) => { const filename = o.customMetadata?.filename ?? o.key.slice(8); const song = songFor(o.key.slice(8), filename); return { id: song.id, filename, title: song.title, artist: song.artist, modifiedAt: o.uploaded.getTime(), tempoBpm: null, key: null, barCount: null, trackCount: null }; }); return json({ files }); }
async function uploadLibrary(request: Request, bucket: R2Bucket): Promise<Response> { const form = await request.formData(); const file = form.get('file'); if (!(file instanceof File)) return json({ error: 'No file uploaded.' }, 400); const filename = file.name.split(/[\\/]/).pop() ?? file.name; if (!GP_EXTENSIONS.some((ext) => filename.toLowerCase().endsWith(ext))) return json({ error: `Unsupported file type. Supported: ${GP_EXTENSIONS.join(', ')}` }, 415); const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12); await bucket.put(keyForId(id), file.stream(), { httpMetadata: { contentType: 'application/octet-stream' }, customMetadata: { filename } }); return json({ song: songFor(id, filename) }, 201); }
function sanitizeSettings(patch: Partial<RoomSettings>): Partial<RoomSettings> { const clean: Partial<RoomSettings> = {}; if (['off', 'click', 'spoken'].includes(String(patch.metronome))) clean.metronome = patch.metronome; if (patch.transposeSemitones !== undefined) clean.transposeSemitones = Math.round(clamp(Number(patch.transposeSemitones), -MAX_TRANSPOSE_SEMITONES, MAX_TRANSPOSE_SEMITONES)); if (patch.playbackSpeed !== undefined) clean.playbackSpeed = clamp(Number(patch.playbackSpeed), .25, 2); if (patch.loop !== undefined) clean.loop = Boolean(patch.loop); if (patch.countInBars !== undefined) clean.countInBars = Math.round(clamp(Number(patch.countInBars), 0, 4)); if (patch.loopRange && typeof patch.loopRange === 'object') clean.loopRange = { startBar: Math.max(1, Math.round(Number(patch.loopRange.startBar))), endBar: Math.max(1, Math.round(Number(patch.loopRange.endBar))) }; if (patch.tracks && typeof patch.tracks === 'object') clean.tracks = Object.fromEntries(Object.entries(patch.tracks).slice(0, 513).map(([key, value]) => [key, { transposeSemitones: Math.round(clamp(Number(value.transposeSemitones), -MAX_TRANSPOSE_SEMITONES, MAX_TRANSPOSE_SEMITONES)), capo: Math.round(clamp(Number(value.capo), MIN_CAPO_FRET, MAX_CAPO_FRET)), muted: Boolean(value.muted), solo: Boolean(value.solo), volume: clamp(Number(value.volume), 0, 1) }])); return clean; }
function clamp(value: number, min: number, max: number): number { return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min; }
