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

export interface RealtimeNotificationItem {
  id: string;
  category: 'notification' | 'warehouse' | 'label';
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

  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private manuallyClosed = false;

  readonly connected = signal<boolean>(false);
  readonly notifications = signal<RealtimeNotificationItem[]>([]);
  readonly gpsByShipment = signal<Record<number, GpsPoint>>({});
  readonly latestGps = signal<GpsPoint | null>(null);
  readonly shipmentUpdateTick = signal<number>(0);

  readonly unreadCount = computed(() =>
    this.notifications().filter((item) => !item.read).length
  );

  async connect(): Promise<void> {
    if (API_CONFIG.useMocks || this.eventSource) {
      return;
    }

    this.manuallyClosed = false;
    await this.loadRecentHistory();
    await this.openEventSource();
  }

  disconnect(): void {
    this.manuallyClosed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.connected.set(false);
  }

  markAllAsRead(): void {
    this.notifications.update((list) =>
      list.map((item) => ({ ...item, read: true }))
    );
  }

  markAsRead(id: string): void {
    this.notifications.update((list) =>
      list.map((item) => (item.id === id ? { ...item, read: true } : item))
    );
  }

  ngOnDestroy(): void {
    this.disconnect();
  }

  private async openEventSource(): Promise<void> {
    if (this.manuallyClosed) {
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

    es.addEventListener('connected', () => {
      this.connected.set(true);
    });

    es.addEventListener('notification', (event: MessageEvent) => {
      this.handleIncomingNotification('notification', event.data);
    });

    es.addEventListener('warehouse', (event: MessageEvent) => {
      this.handleIncomingNotification('warehouse', event.data);
    });

    es.addEventListener('label', (event: MessageEvent) => {
      this.handleIncomingNotification('label', event.data);
    });

    es.addEventListener('gps', (event: MessageEvent) => {
      this.handleIncomingGps(event.data);
    });

    es.onerror = () => {
      this.connected.set(false);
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
    }, 5000);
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

  private async loadRecentHistory(): Promise<void> {
    try {
      const url = `${API_CONFIG.baseUrl}${API_CONFIG.endpoints.realtime}/recent`;
      const items = await firstValueFrom(
        this.http.get<RealtimeEventEnvelope[]>(url)
      );
      if (!Array.isArray(items) || items.length === 0) {
        return;
      }

      const parsed = items
        .filter(
          (item): item is RealtimeEventEnvelope & {
            type: 'notification' | 'warehouse' | 'label';
          } =>
            item.type === 'notification' ||
            item.type === 'warehouse' ||
            item.type === 'label'
        )
        .map((item) =>
          this.parseNotification(item.type, item.payload, item.timestamp, true)
        );

      this.notifications.set(parsed);
    } catch {
      // Si aún no hay historial o no hay sesión activa, continúa sin bloquear
    }
  }

  private handleIncomingNotification(
    category: 'notification' | 'warehouse' | 'label',
    rawPayload: string
  ): void {
    const item = this.parseNotification(
      category,
      rawPayload,
      new Date().toISOString(),
      false
    );
    this.notifications.update((current) => [item, ...current].slice(0, 40));
    this.shipmentUpdateTick.update((n) => n + 1);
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

    const defaultTitles: Record<'notification' | 'warehouse' | 'label', string> = {
      notification: 'Notificación de Envío',
      warehouse: 'Ticket de Bodega / Picking',
      label: 'Guía / Etiqueta Generada'
    };

    const title =
      (parsed['subject'] as string | undefined) ??
      (parsed['title'] as string | undefined) ??
      (shipmentId ? `${defaultTitles[category]} #${shipmentId}` : defaultTitles[category]);

    const message =
      (parsed['message'] as string | undefined) ??
      (parsed['body'] as string | undefined) ??
      (parsed['status']
        ? `Estado actualizado a ${String(parsed['status'])}`
        : rawPayload);

    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      category,
      title,
      message,
      shipmentId,
      timestamp,
      read,
      raw: parsed
    };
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

      const point: GpsPoint = {
        shipmentId,
        lat,
        lng,
        speedKmh: data['speedKmh'] !== undefined ? Number(data['speedKmh']) : undefined,
        progressPercent:
          data['progressPercent'] !== undefined
            ? Number(data['progressPercent'])
            : undefined,
        status: data['status'] ? String(data['status']) : undefined,
        timestamp: data['timestamp']
          ? String(data['timestamp'])
          : new Date().toISOString()
      };

      this.latestGps.set(point);
      this.gpsByShipment.update((map) => ({
        ...map,
        [shipmentId]: point
      }));
      this.shipmentUpdateTick.update((n) => n + 1);
    } catch {
      // Ignora tramas malformadas
    }
  }
}