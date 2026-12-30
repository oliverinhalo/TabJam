import type { ClientToServerEvents, ServerToClientEvents } from '@tabjam/shared';

type Listener = (payload: any, ack?: (result: any) => void) => void;

/** Small typed-enough WebSocket client for the Cloudflare Worker protocol. */
export class RoomSocket {
  private socket!: WebSocket;
  private readonly url: string;
  private closed = false;
  private readonly listeners = new Map<string, Set<Listener>>();
  private nextAck = 1;
  private readonly acks = new Map<number, (result: any) => void>();
  connected = false;

  constructor(roomId: string) {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.url = `${protocol}//${location.host}/api/rooms/${roomId}`;
    this.open();
  }

  private open(): void {
    this.socket = new WebSocket(this.url);
    this.socket.addEventListener('open', () => {
      this.connected = true;
      this.dispatch('connect');
    });
    this.socket.addEventListener('close', () => {
      this.connected = false;
      this.dispatch('disconnect');
      if (!this.closed) setTimeout(() => this.open(), 1000);
    });
    this.socket.addEventListener('message', (event) => {
      let message: { event?: string; payload?: unknown; ackId?: number; result?: unknown };
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.ackId !== undefined) {
        this.acks.get(message.ackId)?.(message.result);
        this.acks.delete(message.ackId);
      } else if (message.event) {
        this.dispatch(message.event, message.payload);
      }
    });
  }

  on(event: string, listener: Listener): this {
    const set = this.listeners.get(event) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(event, set);
    return this;
  }

  emit(event: string, payload?: unknown, ack?: (result: any) => void): this {
    const message: { event: string; payload?: unknown; ackId?: number } = { event, payload };
    if (ack) {
      message.ackId = this.nextAck++;
      this.acks.set(message.ackId, ack);
    }
    if (this.connected) this.socket.send(JSON.stringify(message));
    return this;
  }

  removeAllListeners(): void { this.listeners.clear(); }
  disconnect(): void { this.closed = true; this.socket.close(); }

  private dispatch(event: string, payload?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }
}

export type TabJamSocket = RoomSocket;
export type ClientEvents = ClientToServerEvents;
export type ServerEvents = ServerToClientEvents;
