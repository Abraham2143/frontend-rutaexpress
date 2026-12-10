import { Component, OnInit, effect, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterOutlet } from '@angular/router';
import { MsalService } from '@azure/msal-angular';
import {
  RealtimeNotificationItem,
  RealtimeService
} from './service/realtime.service';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App implements OnInit {
  isAuthenticated = signal<boolean>(false);
  drawerOpen = signal<boolean>(false);
  activeToast = signal<RealtimeNotificationItem | null>(null);

  private lastToastId: string | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private authService: MsalService,
    private router: Router,
    public realtimeService: RealtimeService
  ) {
    effect(() => {
      const items = this.realtimeService.notifications();
      const latest = items[0];
      if (latest && !latest.read && latest.id !== this.lastToastId) {
        this.lastToastId = latest.id;
        this.showToast(latest);
      }
    });
  }

  ngOnInit(): void {
    this.authService
      .handleRedirectObservable({ navigateToLoginRequestUrl: false })
      .subscribe({
        next: (result) => {
          const account =
            result?.account ??
            this.authService.instance.getActiveAccount() ??
            this.authService.instance.getAllAccounts()[0] ??
            null;

          const currentPath = this.router.url.split(/[?#]/, 1)[0];

          if (!account) {
            this.isAuthenticated.set(false);
            this.realtimeService.disconnect();
            if (currentPath === '/auth/callback') {
              void this.router.navigateByUrl('/login', { replaceUrl: true });
            }
            return;
          }

          this.authService.instance.setActiveAccount(account);
          this.isAuthenticated.set(true);
          void this.realtimeService.connect();

          if (
            result?.account ||
            currentPath === '/auth/callback' ||
            currentPath === '/login' ||
            currentPath === '/' ||
            currentPath === ''
          ) {
            void this.router.navigateByUrl('/dashboard', { replaceUrl: true });
          }
        },
        error: (error) => {
          console.error('Error al procesar el redirect de MSAL:', error);
          this.isAuthenticated.set(false);

          if (this.router.url.startsWith('/auth/callback')) {
            void this.router.navigateByUrl('/login', { replaceUrl: true });
          }
        }
      });
  }

  toggleDrawer(): void {
    const next = !this.drawerOpen();
    this.drawerOpen.set(next);
    if (next) {
      this.realtimeService.markAllAsRead();
    }
  }

  closeDrawer(): void {
    this.drawerOpen.set(false);
  }

  dismissToast(): void {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.activeToast.set(null);
  }

  getCategoryLabel(category: RealtimeNotificationItem['category']): string {
    switch (category) {
      case 'warehouse':
        return 'Bodega';
      case 'label':
        return 'Etiqueta PDF';
      case 'gps':
        return 'GPS';
      case 'catalog':
        return 'Catálogo';
      default:
        return 'Envío';
    }
  }

  getCategoryBg(category: RealtimeNotificationItem['category']): string {
    switch (category) {
      case 'warehouse':
        return '#fef3c7';
      case 'label':
        return '#f3e8ff';
      case 'gps':
        return '#dcfce7';
      case 'catalog':
        return '#e0f2fe';
      default:
        return '#dbeafe';
    }
  }

  getCategoryColor(category: RealtimeNotificationItem['category']): string {
    switch (category) {
      case 'warehouse':
        return '#92400e';
      case 'label':
        return '#6b21a8';
      case 'gps':
        return '#166534';
      case 'catalog':
        return '#075985';
      default:
        return '#1d4ed8';
    }
  }

  private showToast(item: RealtimeNotificationItem): void {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
    }
    this.activeToast.set(item);
    this.toastTimer = setTimeout(() => {
      this.activeToast.set(null);
      this.toastTimer = null;
    }, 6000);
  }
}

export { App as AppComponent };