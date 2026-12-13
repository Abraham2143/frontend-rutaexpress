import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { API_CONFIG } from '../core/api.config';
import { API_SCOPE, msalInstance } from '../core/auth.config';

export interface RealtimeEventEnvelope {
  type: string;
  timestamp: string;
  payload: string;
}

export type RealtimeCategory =
  | 'notification'
  | 'warehouse'
  | 'label'
  | 'catalog';

export interface RealtimeNotificationItem {
  id: string;
  category: RealtimeCategory;
  title: string;
  message: string;
  shipmentId?: number | string;
  timestamp: string;
  read: boolean;
  raw: Record<string, unknown>;
}

export interface GpsPoint {
  shipmentId: number;
  lat: number;
  lng: number;
  originLat?: number;
  originLng?: number;
  destLat?: number;
  destLng?: number;
  direccionOrigen?: string;
  direccionDestino?: string;
  speedKmh?: number;
  progressPercent?: number;
  status?: string;
  timestamp: string;
}

@Injectable({
  providedIn: 'root'
})
export class RealtimeService implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly STORAGE_KEY = 'rutaexpress_realtime_activities_v1';
  private readonly MAX_ITEMS = 100;

  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundSyncTimer: ReturnType<typeof setInterval> | null = null;
  private isConnecting = false;
  private historyLoaded = false;
  private manuallyClosed = false;
  private consecutiveErrors = 0;
  private seenActivityKeys = new Set<string>();

  readonly connected = signal<boolean>(false);
  readonly notifications = signal<RealtimeNotificationItem[]>([]);
  readonly gpsByShipment = signal<Record<number, GpsPoint>>({});
  readonly latestGps = signal<GpsPoint | null>(null);
  readonly shipmentUpdateTick = signal<number>(0);
  readonly gpsUpdateTick = signal<number>(0);

  readonly unreadCount = computed(() =>
    this.notifications().filter((item) => !item.read).length
  );

  constructor() {
    this.restoreFromStorage();
  }

  async connect(): Promise<void> {
    if (API_CONFIG.useMocks) {
      return;
    }

    this.manuallyClosed = false;
    this.startBackgroundSync();

    if (this.eventSource || this.isConnecting) {
      return;
    }

    this.isConnecting = true;
    try {
      if (!this.historyLoaded) {
        this.historyLoaded = true;
        await this.loadRecentHistory(true);
      }
      await this.openEventSource();
    } finally {
      this.isConnecting = false;
    }
  }

  async refreshFromServer(): Promise<void> {
    await this.loadRecentHistory(false);
  }

  pushActivity(params: {
    category: RealtimeCategory;
    title: string;
    message: string;
    shipmentId?: number | string;
    dedupId?: string;
    read?: boolean;
  }): void {
    const dedupKey =
      params.dedupId ??
      `${params.category}|${params.shipmentId ?? ''}|${params.title}|${params.message}`;

    if (this.seenActivityKeys.has(dedupKey)) {
      return;
    }
    this.seenActivityKeys.add(dedupKey);

    const item: RealtimeNotificationItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      category: params.category,
      title: params.title,
      message: params.message,
      shipmentId: params.shipmentId,
      timestamp: new Date().toISOString(),
      read: params.read ?? false,
      raw: { dedupKey }
    };

    this.notifications.update((current) => {
      const updated = [item, ...current].slice(0, this.MAX_ITEMS);
      this.saveToStorage(updated);
      return updated;
    });
  }

  disconnect(): void {
    this.manuallyClosed = true;
    this.isConnecting = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.backgroundSyncTimer) {
      clearInterval(this.backgroundSyncTimer);
      this.backgroundSyncTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.connected.set(false);
  }

  markAllAsRead(): void {
    this.notifications.update((list) => {
      const updated = list.map((item) => ({ ...item, read: true }));
      this.saveToStorage(updated);
      return updated;
    });
  }

  markAsRead(id: string): void {
    this.notifications.update((list) => {
      const updated = list.map((item) =>
        item.id === id ? { ...item, read: true } : item
      );
      this.saveToStorage(updated);
      return updated;
    });
  }

  ngOnDestroy(): void {
    this.disconnect();
  }

  private restoreFromStorage(): void {
    try {
      const raw = localStorage.getItem(this.STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as RealtimeNotificationItem[];
      if (!Array.isArray(saved)) return;

      const valid = saved
        .filter((item) => (item.category as string) !== 'gps')
        .slice(0, this.MAX_ITEMS);

      for (const item of valid) {
        const storedKey = item.raw?.['dedupKey'] as string | undefined;
        this.seenActivityKeys.add(storedKey ?? this.buildDedupKey(item));
      }

      this.notifications.set(valid);
    } catch {
      // Ignorar si localStorage no está disponible
    }
  }

  private saveToStorage(items: RealtimeNotificationItem[]): void {
    try {
      localStorage.setItem(
        this.STORAGE_KEY,
        JSON.stringify(items.slice(0, this.MAX_ITEMS))
      );
    } catch {
      // Ignorar si localStorage está lleno o bloqueado
    }
  }

  private startBackgroundSync(): void {
    if (this.backgroundSyncTimer) {
      return;
    }
    this.backgroundSyncTimer = setInterval(() => {
      if (this.manuallyClosed) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      void this.loadRecentHistory(false);
    }, 3000);
  }

  private async openEventSource(): Promise<void> {
    if (this.manuallyClosed || this.eventSource) {
      return;
    }

    const token = await this.acquireAccessToken();
    if (!token) {
      this.scheduleReconnect();
      return;
    }

    const streamUrl = `${API_CONFIG.baseUrl}${API_CONFIG.endpoints.realtime}/stream?access_token=${encodeURIComponent(token)}`;
    const es = new EventSource(streamUrl);
    this.eventSource = es;

    es.onopen = () => {
      this.consecutiveErrors = 0;
      this.connected.set(true);
    };

    es.addEventListener('connected', () => {
      this.consecutiveErrors = 0;
      this.connected.set(true);
    });

    es.addEventListener('notification', (event: MessageEvent) => {
      this.consecutiveErrors = 0;
      this.handleIncomingNotification('notification', event.data);
    });

    es.addEventListener('warehouse', (event: MessageEvent) => {
      this.consecutiveErrors = 0;
      this.handleIncomingNotification('warehouse', event.data);
    });

    es.addEventListener('label', (event: MessageEvent) => {
      this.consecutiveErrors = 0;
      this.handleIncomingNotification('label', event.data);
    });

    es.addEventListener('gps', (event: MessageEvent) => {
      this.consecutiveErrors = 0;
      this.handleIncomingGps(event.data);
    });

    es.onerror = () => {
      this.consecutiveErrors += 1;
      if (this.consecutiveErrors >= 3) {
        this.connected.set(false);
      }
      es.close();
      if (this.eventSource === es) {
        this.eventSource = null;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.manuallyClosed || this.reconnectTimer) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openEventSource();
    }, 1000);
  }

  private async acquireAccessToken(): Promise<string | null> {
    try {
      await msalInstance.initialize();
      const account =
        msalInstance.getActiveAccount() ?? msalInstance.getAllAccounts()[0];
      if (!account) {
        return null;
      }
      const result = await msalInstance.acquireTokenSilent({
        scopes: [API_SCOPE],
        account
      });
      return result.accessToken || null;
    } catch {
      return null;
    }
  }

  private async loadRecentHistory(initialLoad: boolean): Promise<void> {
    try {
      const url = `${API_CONFIG.baseUrl}${API_CONFIG.endpoints.realtime}/recent`;
      const items = await firstValueFrom(
        this.http.get<RealtimeEventEnvelope[]>(url)
      );

      this.consecutiveErrors = 0;
      this.connected.set(true);

      if (!Array.isArray(items) || items.length === 0) {
        return;
      }

      const newNotifications: RealtimeNotificationItem[] = [];
      for (const item of items) {
        if (item.type === 'gps') {
          this.handleIncomingGps(item.payload);
          continue;
        }

        if (
          item.type === 'notification' ||
          item.type === 'warehouse' ||
          item.type === 'label'
        ) {
          const parsedItem = this.parseNotification(
            item.type,
            item.payload,
            item.timestamp,
            initialLoad
          );
          const dedupKey =
            (parsedItem.raw['dedupKey'] as string | undefined) ??
            this.buildDedupKey(parsedItem);

          if (!this.seenActivityKeys.has(dedupKey)) {
            this.seenActivityKeys.add(dedupKey);
            newNotifications.push(parsedItem);
          }
        }
      }

      if (newNotifications.length > 0) {
        this.notifications.update((current) => {
          const updated = [...newNotifications, ...current].slice(0, this.MAX_ITEMS);
          this.saveToStorage(updated);
          return updated;
        });
        if (!initialLoad) {
          this.shipmentUpdateTick.update((n) => n + 1);
        }
      }
    } catch {
      // Continúa sin bloquear
    }
  }

  private handleIncomingNotification(
    category: 'notification' | 'warehouse' | 'label',
    rawPayload: string
  ): void {
    const now = new Date().toISOString();
    const item = this.parseNotification(category, rawPayload, now, false);
    const dedupKey =
      (item.raw['dedupKey'] as string | undefined) ?? this.buildDedupKey(item);

    if (this.seenActivityKeys.has(dedupKey)) {
      return;
    }
    this.seenActivityKeys.add(dedupKey);

    this.notifications.update((current) => {
      const updated = [item, ...current].slice(0, this.MAX_ITEMS);
      this.saveToStorage(updated);
      return updated;
    });
    this.shipmentUpdateTick.update((n) => n + 1);
  }

  private buildDedupKey(item: RealtimeNotificationItem): string {
    return `${item.category}|${item.shipmentId ?? ''}|${item.title}|${item.message}`;
  }

  private parseNotification(
    category: 'notification' | 'warehouse' | 'label',
    rawPayload: string,
    timestamp: string,
    read: boolean
  ): RealtimeNotificationItem {
    let parsed: Record<string, unknown> = {};
    try {
      const obj = JSON.parse(rawPayload);
      if (obj && typeof obj === 'object') {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      parsed = { message: rawPayload };
    }

    const shipmentId =
      (parsed['shipmentId'] as number | string | undefined) ??
      (parsed['id'] as number | string | undefined);

    const rawStatus = parsed['status']
      ? String(parsed['status']).toUpperCase()
      : '';

    const tracking = parsed['trackingNumber']
      ? `#${String(parsed['trackingNumber'])}`
      : shipmentId
        ? `#${shipmentId}`
        : '';

    const defaultTitles: Record<'notification' | 'warehouse' | 'label', string> = {
      notification:
        rawStatus === 'CREADO'
          ? `Nuevo Envío Registrado ${tracking}`.trim()
          : `Actualización de Envío ${tracking}`.trim(),
      warehouse: `Orden de Bodega / Picking ${tracking}`.trim(),
      label: `Guía / Etiqueta Generada ${tracking}`.trim()
    };

    const title =
      (parsed['subject'] as string | undefined) ??
      (parsed['title'] as string | undefined) ??
      defaultTitles[category];

    const statusText = rawStatus ? this.humanizeStatus(rawStatus) : '';

    const message =
      (parsed['message'] as string | undefined) ??
      (parsed['body'] as string | undefined) ??
      (statusText ? `Estado actualizado a ${statusText}` : rawPayload);

    const dedupKey =
      shipmentId && rawStatus
        ? `shipment|${shipmentId}|${rawStatus}`
        : `${category}|${shipmentId ?? ''}|${title}|${message}`;

    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      category,
      title,
      message,
      shipmentId,
      timestamp,
      read,
      raw: { ...parsed, dedupKey }
    };
  }

  private humanizeStatus(status: string): string {
    switch (status.toUpperCase()) {
      case 'CREADO':
        return '1. Recibido';
      case 'ACEPTADO':
        return '2. Confirmado';
      case 'EN_BODEGA':
        return '3. En sucursal';
      case 'EN_RUTA':
        return '4. En ruta';
      case 'ENTREGADO':
        return '5. Entregado';
      case 'CANCELADO':
        return 'Cancelado';
      default:
        return status;
    }
  }

  private handleIncomingGps(rawPayload: string): void {
    try {
      const data = JSON.parse(rawPayload) as Record<string, unknown>;
      const shipmentId = Number(data['shipmentId'] ?? data['id']);
      const lat = Number(data['latitude'] ?? data['lat']);
      const lng = Number(data['longitude'] ?? data['lng'] ?? data['lon']);

      if (!Number.isFinite(shipmentId) || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        return;
      }

      const incomingTimestamp = data['timestamp']
        ? String(data['timestamp'])
        : data['occurredAt']
          ? String(data['occurredAt'])
          : new Date().toISOString();

      const existing = this.gpsByShipment()[shipmentId];
      if (existing && existing.timestamp === incomingTimestamp) {
        return;
      }

      const point: GpsPoint = {
        shipmentId,
        lat,
        lng,
        originLat: data['originLat'] !== undefined ? Number(data['originLat']) : undefined,
        originLng: data['originLng'] !== undefined ? Number(data['originLng']) : undefined,
        destLat: data['destLat'] !== undefined ? Number(data['destLat']) : undefined,
        destLng: data['destLng'] !== undefined ? Number(data['destLng']) : undefined,
        direccionOrigen: data['direccionOrigen'] ? String(data['direccionOrigen']) : undefined,
        direccionDestino: data['direccionDestino'] ? String(data['direccionDestino']) : undefined,
        speedKmh: data['speedKmh'] !== undefined ? Number(data['speedKmh']) : undefined,
        progressPercent:
          data['progressPercent'] !== undefined
            ? Number(data['progressPercent'])
            : undefined,
        status: data['status'] ? String(data['status']) : undefined,
        timestamp: incomingTimestamp
      };

      this.latestGps.set(point);
      this.gpsByShipment.update((map) => ({
        ...map,
        [shipmentId]: point
      }));
      this.gpsUpdateTick.update((n) => n + 1);
    } catch {
      // Ignora tramas malformadas
    }
  }
}