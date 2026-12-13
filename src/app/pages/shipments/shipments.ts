import {
  ChangeDetectorRef,
  Component,
  OnInit,
  effect
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';

import { RoleService, UserRole } from '../../core/role';
import {
  CreateShipmentRequest,
  ShipmentResponse,
  ShipmentsService,
  ShipmentStatus
} from '../../service/shipments.service';
import { CatalogService } from '../../service/catalog.service';
import { GpsPoint, RealtimeService } from '../../service/realtime.service';

export interface ProcessStep {
  key: ShipmentStatus;
  stepNumber: number;
  title: string;
  description: string;
}

@Component({
  selector: 'app-shipments',
  imports: [
    CommonModule,
    FormsModule,
    RouterLink
  ],
  templateUrl: './shipments.html',
  styleUrl: './shipments.css'
})
export class Shipments implements OnInit {
  private readonly DELETED_STORAGE_KEY = 'rutaexpress_deleted_shipments';
  private readonly CATALOG_OVERRIDES_KEY = 'rutaexpress_catalog_overrides';

  /* =====================================================
     DATOS
  ===================================================== */
  shipments: ShipmentResponse[] = [];
  catalogServices: any[] = [];
  searchTerm = '';
  statusFilter: 'Todos' | ShipmentStatus = 'Todos';

  showModal = false;
  loading = false;
  saving = false;
  errorMessage = '';

  /* =====================================================
     SEGUIMIENTO GPS EN TIEMPO REAL
  ===================================================== */
  simulatingShipmentId: number | null = null;
  activeGpsShipmentId: number | null = null;
  gpsMapFocus: 'destination' | 'current' | 'origin' = 'destination';
  private cachedMapShipmentId: number | null = null;
  private cachedMapCoords = '';
  private cachedMapUrl: SafeResourceUrl | null = null;

  /* =====================================================
     MODAL CAMBIO DE ESTADO Y OBSERVACIONES (SOLO EN RUTA)
  ===================================================== */
  showStatusModal = false;
  selectedShipmentForStatus: ShipmentResponse | null = null;
  nextStatusToApply: ShipmentStatus | null = null;
  statusComment = '';

  readonly quickObservations: string[] = [
    'Caja presenta un agujero o abolladura leve en el costado al retirar.',
    'Embalaje con desgaste, contenido intacto.',
    'Caja sellada y en buen estado al retiro.'
  ];

  /* =====================================================
     MODAL CANCELAR ENVÍO CON MOTIVO
  ===================================================== */
  showCancelModal = false;
  selectedShipmentForCancel: ShipmentResponse | null = null;
  cancelReason = '';

  readonly quickCancelReasons: string[] = [
    'Solicitud de cancelación por parte del cliente.',
    'Error en los datos de destino o registro del pedido.',
    'Pedido duplicado o sin disponibilidad operativa.'
  ];

  /* =====================================================
     MODAL TRAZABILIDAD (5 PROCESOS) Y COMENTARIOS
  ===================================================== */
  showDetailModal = false;
  selectedShipmentForDetail: ShipmentResponse | null = null;

  readonly processSteps: ProcessStep[] = [
    {
      key: 'CREADO',
      stepNumber: 1,
      title: 'Pedido Recibido',
      description: 'Solicitud registrada en plataforma.'
    },
    {
      key: 'ACEPTADO',
      stepNumber: 2,
      title: 'Pedido Confirmado',
      description: 'Orden validada para gestión logística.'
    },
    {
      key: 'EN_BODEGA',
      stepNumber: 3,
      title: 'Llegada a Sucursal',
      description: 'Paquete recepcionado en sucursal/bodega.'
    },
    {
      key: 'EN_RUTA',
      stepNumber: 4,
      title: 'Retiro por Chofer',
      description: 'Inspección de estado de la caja y traslado en ruta.'
    },
    {
      key: 'ENTREGADO',
      stepNumber: 5,
      title: 'Entrega Realizada',
      description: 'Pedido entregado en destino final.'
    }
  ];

  /* =====================================================
     NUEVO ENVÍO
  ===================================================== */
  newShipment: CreateShipmentRequest = {
    clienteId: '',
    destinatarioNombre: '',
    destinatarioEmail: '',
    direccionOrigen: '',
    direccionDestino: '',
    servicioId: 1
  };

  constructor(
    public roleService: RoleService,
    public realtimeService: RealtimeService,
    private shipmentsService: ShipmentsService,
    private catalogService: CatalogService,
    private sanitizer: DomSanitizer,
    private changeDetector: ChangeDetectorRef
  ) {
    effect(() => {
      const tick = this.realtimeService.shipmentUpdateTick();
      if (tick > 0) {
        this.refreshShipmentsSilently();
      }
      this.changeDetector.detectChanges();
    });

    effect(() => {
      this.realtimeService.gpsUpdateTick();
      this.realtimeService.gpsByShipment();
      this.changeDetector.detectChanges();
    });
  }

  ngOnInit(): void {
    void this.realtimeService.connect();
    this.loadShipments();
    this.loadCatalogServices();
  }

  /* =====================================================
     GESTIÓN LOCAL DE PEDIDOS OCULTOS DE LA VISTA
  ===================================================== */
  private getDeletedIds(): number[] {
    try {
      const raw = localStorage.getItem(this.DELETED_STORAGE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  private saveDeletedId(id: number): void {
    try {
      const current = this.getDeletedIds();
      if (!current.includes(id)) {
        localStorage.setItem(
          this.DELETED_STORAGE_KEY,
          JSON.stringify([...current, id])
        );
      }
    } catch {
      // Ignorar si localStorage no está disponible
    }
  }

  private applyCatalogOverrides(services: any[]): any[] {
    try {
      const raw = localStorage.getItem(this.CATALOG_OVERRIDES_KEY);
      if (!raw) return services;
      const overrides = JSON.parse(raw) as Record<string, any>;
      return services.map(s => (overrides[s.id] ? { ...s, ...overrides[s.id] } : s));
    } catch {
      return services;
    }
  }

  /* =====================================================
     SERVICIOS ACTIVOS DEL CATÁLOGO
  ===================================================== */
  get activeCatalogServices(): any[] {
    return this.catalogServices.filter(
      service => service.status !== 'Inactivo' && service.activo !== false
    );
  }

  /* =====================================================
     VALIDACIÓN DE ID DUPLICADO
  ===================================================== */
  get isDuplicateId(): boolean {
    const cleanId = this.newShipment.clienteId.trim().toLowerCase();
    if (!cleanId) return false;

    return this.shipments.some(
      s =>
        s.status !== 'CANCELADO' &&
        (s.clienteId || '').trim().toLowerCase() === cleanId
    );
  }

  /* =====================================================
     CARGAR SERVICIOS DEL CATÁLOGO (CON CAMBIOS DEL ADMIN)
  ===================================================== */
  loadCatalogServices(): void {
    const fallbackServices = [
      { id: 1, nombre: 'Estándar', name: 'Estándar', tiempoEntrega: '3 a 5 días', deliveryTime: '3 a 5 días', tarifa: 4990, fare: 4990, price: 4990, status: 'Activo', activo: true },
      { id: 2, nombre: 'Express', name: 'Express', tiempoEntrega: '3 a 5 días', deliveryTime: '3 a 5 días', tarifa: 7990, fare: 7990, price: 7990, status: 'Activo', activo: true },
      { id: 3, nombre: 'Same Day', name: 'Same Day', tiempoEntrega: '3 a 5 días', deliveryTime: '3 a 5 días', tarifa: 11990, fare: 11990, price: 11990, status: 'Activo', activo: true }
    ];

    this.catalogService.getServices().subscribe({
      next: (services: any[]) => {
        const base = services && services.length > 0 ? services : fallbackServices;
        this.catalogServices = this.applyCatalogOverrides(base);

        const active = this.activeCatalogServices;
        if (active.length > 0 && active[0].id) {
          this.newShipment.servicioId = active[0].id;
        }
        this.changeDetector.detectChanges();
      },
      error: (error) => {
        console.error('Error cargando servicios del catálogo, usando fallback:', error);
        this.catalogServices = this.applyCatalogOverrides(fallbackServices);
        const active = this.activeCatalogServices;
        if (active.length > 0 && active[0].id) {
          this.newShipment.servicioId = active[0].id;
        }
        this.changeDetector.detectChanges();
      }
    });
  }

  /* =====================================================
     CARGAR ENVÍOS REALES
  ===================================================== */
  loadShipments(): void {
    this.loading = true;
    this.errorMessage = '';

    this.shipmentsService.getShipments().subscribe({
      next: (shipments) => {
        const deletedIds = this.getDeletedIds();
        this.shipments = shipments.filter(s => !deletedIds.includes(s.id));
        this.syncSelectedDetailShipment();
        this.loading = false;
        this.changeDetector.detectChanges();
      },
      error: (error) => {
        console.error('Error cargando envíos:', error);
        this.errorMessage = this.getErrorMessage(
          error,
          'No fue posible cargar los envíos.'
        );
        this.loading = false;
        this.changeDetector.detectChanges();
      }
    });
  }

  refreshShipmentsSilently(): void {
    this.shipmentsService.getShipments().subscribe({
      next: (shipments) => {
        const deletedIds = this.getDeletedIds();
        this.shipments = shipments.filter(s => !deletedIds.includes(s.id));
        this.syncSelectedDetailShipment();
        this.changeDetector.detectChanges();
      },
      error: () => {
        // Silencioso en refrescos automáticos
      }
    });
  }

  private syncSelectedDetailShipment(): void {
    if (!this.selectedShipmentForDetail) return;
    const updated = this.shipments.find(
      s => s.id === this.selectedShipmentForDetail?.id
    );
    if (updated) {
      this.selectedShipmentForDetail = updated;
    }
  }

  /* =====================================================
     SEGUIMIENTO GPS EN VIVO (ABRIR / CERRAR AL PRESIONAR)
  ===================================================== */
  /* =====================================================
     SEGUIMIENTO GPS EN VIVO (ABRIR / CERRAR AL PRESIONAR)
  ===================================================== */
  simulateGps(shipment: ShipmentResponse, forceOpen = false): void {
    if (this.simulatingShipmentId === shipment.id) return;

    if (!forceOpen && this.activeGpsShipmentId === shipment.id) {
      this.activeGpsShipmentId = null;
      this.changeDetector.detectChanges();
      return;
    }

    const previousTimestamp =
      this.realtimeService.gpsByShipment()[shipment.id]?.timestamp;

    this.simulatingShipmentId = shipment.id;
    this.activeGpsShipmentId = shipment.id;
    this.gpsMapFocus =
      shipment.status === 'EN_RUTA' || shipment.status === 'ENTREGADO'
        ? 'current'
        : 'destination';
    this.errorMessage = '';

    this.shipmentsService.simulateGps(shipment.id).subscribe({
      next: () => {
        this.simulatingShipmentId = null;
        this.changeDetector.detectChanges();

        [350, 900, 1600, 2600].forEach((delay) => {
          setTimeout(async () => {
            const currentTs =
              this.realtimeService.gpsByShipment()[shipment.id]?.timestamp;
            if (currentTs && currentTs !== previousTimestamp) {
              this.changeDetector.detectChanges();
              return;
            }
            await this.realtimeService.refreshFromServer();
            this.changeDetector.detectChanges();
          }, delay);
        });
      },
      error: (error) => {
        console.error('Error consultando GPS:', error);
        this.errorMessage = this.getErrorMessage(
          error,
          'No fue posible obtener la ubicación GPS.'
        );
        this.simulatingShipmentId = null;
        this.changeDetector.detectChanges();
      }
    });
  }

  setGpsMapFocus(focus: 'destination' | 'current' | 'origin'): void {
    this.gpsMapFocus = focus;
    this.cachedMapCoords = '';
    this.changeDetector.detectChanges();
  }

  get activeGpsPoint(): GpsPoint | null {
    if (this.activeGpsShipmentId === null) {
      return null;
    }
    const gpsMap = this.realtimeService.gpsByShipment();
    return gpsMap[this.activeGpsShipmentId] ?? null;
  }

  get activeGpsShipment(): ShipmentResponse | null {
    const point = this.activeGpsPoint;
    if (!point) return null;
    return this.shipments.find(s => s.id === point.shipmentId) ?? null;
  }

  getGpsForShipment(shipmentId: number): GpsPoint | null {
    return this.realtimeService.gpsByShipment()[shipmentId] ?? null;
  }

  getFocusedCoords(point: GpsPoint): { lat: number; lng: number; label: string } {
    if (this.gpsMapFocus === 'destination') {
      return {
        lat: point.destLat ?? point.lat,
        lng: point.destLng ?? point.lng,
        label: 'Destino de entrega (Destinatario)'
      };
    }
    if (this.gpsMapFocus === 'origin') {
      return {
        lat: point.originLat ?? point.lat,
        lng: point.originLng ?? point.lng,
        label: 'Punto de origen / salida'
      };
    }
    return {
      lat: point.lat,
      lng: point.lng,
      label: 'Posición actual del vehículo'
    };
  }

  getGpsMapUrl(point: GpsPoint): SafeResourceUrl {
    const focused = this.getFocusedCoords(point);
    const coordsKey = `${this.gpsMapFocus}|${focused.lat.toFixed(5)},${focused.lng.toFixed(5)}`;
    if (
      this.cachedMapUrl &&
      this.cachedMapShipmentId === point.shipmentId &&
      this.cachedMapCoords === coordsKey
    ) {
      return this.cachedMapUrl;
    }

    const delta = 0.015;
    const minLng = focused.lng - delta;
    const minLat = focused.lat - delta;
    const maxLng = focused.lng + delta;
    const maxLat = focused.lat + delta;

    const rawUrl = `https://www.openstreetmap.org/export/embed.html?bbox=${minLng}%2C${minLat}%2C${maxLng}%2C${maxLat}&layer=mapnik&marker=${focused.lat}%2C${focused.lng}`;
    this.cachedMapShipmentId = point.shipmentId;
    this.cachedMapCoords = coordsKey;
    this.cachedMapUrl = this.sanitizer.bypassSecurityTrustResourceUrl(rawUrl);
    return this.cachedMapUrl;
  }

  getExternalRouteUrl(point: GpsPoint, shipment?: ShipmentResponse | null): string {
    const origin = encodeURIComponent(
      shipment?.direccionOrigen || point.direccionOrigen || `${point.originLat ?? point.lat},${point.originLng ?? point.lng}`
    );
    const dest = encodeURIComponent(
      shipment?.direccionDestino || point.direccionDestino || `${point.destLat ?? point.lat},${point.destLng ?? point.lng}`
    );
    return `https://www.google.com/maps/dir/?api=1&origin=${origin}&destination=${dest}&travelmode=driving`;
  }

  /* =====================================================
     ROLES Y PERMISOS
  ===================================================== */
  get currentRole(): UserRole | null {
    return this.roleService.getRole();
  }

  changeRole(role: UserRole): void {
    this.roleService.setRole(role);
  }

  get roleName(): string {
    if (this.currentRole === 'ADMIN') return 'Administrador';
    if (this.currentRole === 'DISPATCHER') return 'Despachador';
    if (this.currentRole === 'AUDITOR') return 'Auditor';
    return 'Cliente';
  }

  get canCreateShipment(): boolean {
    return this.roleService.canCreateShipment();
  }

  get canChangeStatus(): boolean {
    return this.roleService.canChangeShipmentStatus();
  }

  get canAccessShipments(): boolean {
    return this.roleService.canAccessShipments();
  }

  get canAccessCatalog(): boolean {
    return this.roleService.canAccessCatalog();
  }

  get canAccessReports(): boolean {
    return this.roleService.canAccessReports();
  }

  get canAccessAudit(): boolean {
    return this.roleService.canAccessAudit();
  }

  get activeShipmentsCount(): number {
    return this.shipments.filter(s => s.status !== 'CANCELADO').length;
  }

  get pendingCount(): number {
    return this.shipments.filter(shipment => shipment.status === 'CREADO').length;
  }

  get filteredShipments(): ShipmentResponse[] {
    const text = this.searchTerm.trim().toLowerCase();

    return this.shipments.filter(shipment => {
      const matchesSearch =
        shipment.trackingNumber.toLowerCase().includes(text) ||
        shipment.destinatarioNombre.toLowerCase().includes(text) ||
        shipment.direccionDestino.toLowerCase().includes(text) ||
        shipment.clienteId.toLowerCase().includes(text);

      const matchesStatus =
        this.statusFilter === 'Todos'
          ? shipment.status !== 'CANCELADO'
          : shipment.status === this.statusFilter;

      return matchesSearch && matchesStatus;
    });
  }

  /* =====================================================
     MODAL CREAR ENVÍO
  ===================================================== */
  openModal(): void {
    if (!this.canCreateShipment) return;
    this.catalogServices = this.applyCatalogOverrides(this.catalogServices);

    const active = this.activeCatalogServices;
    const isCurrentActive = active.some(s => s.id === Number(this.newShipment.servicioId));
    if (!isCurrentActive) {
      this.newShipment.servicioId = active.length > 0 ? active[0].id : 0;
    }

    this.errorMessage = '';
    this.showModal = true;
  }

  closeModal(): void {
    if (this.saving) return;
    this.showModal = false;
  }

  createShipment(): void {
    if (!this.canCreateShipment) return;

    const active = this.activeCatalogServices;
    if (active.length === 0) {
      this.errorMessage = 'No hay tipos de envío activos disponibles en el catálogo.';
      return;
    }

    const selectedServiceId = Number(this.newShipment.servicioId);
    const isServiceActive = active.some(s => s.id === selectedServiceId);
    if (!isServiceActive) {
      this.errorMessage = 'El tipo de servicio seleccionado está inactivo. Elige un servicio activo.';
      return;
    }

    const missingFields: string[] = [];
    if (!this.newShipment.clienteId.trim()) {
      missingFields.push('ID del Pedido');
    }
    if (!this.newShipment.destinatarioNombre.trim()) {
      missingFields.push('Destinatario');
    }
    if (!this.newShipment.destinatarioEmail.trim()) {
      missingFields.push('Correo del destinatario');
    }
    if (!this.newShipment.direccionOrigen.trim()) {
      missingFields.push('Dirección de origen');
    }
    if (!this.newShipment.direccionDestino.trim()) {
      missingFields.push('Dirección de destino');
    }
    if (!selectedServiceId) {
      missingFields.push('Tipo de servicio');
    }

    if (missingFields.length === 1) {
      this.errorMessage = `Falta completar el campo: ${missingFields[0]}.`;
      return;
    }

    if (missingFields.length > 1) {
      this.errorMessage = `Faltan completar los siguientes campos: ${missingFields.join(', ')}.`;
      return;
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(this.newShipment.destinatarioEmail.trim())) {
      this.errorMessage = 'Ingresa un correo electrónico válido en el campo "Correo del destinatario".';
      return;
    }

    if (this.isDuplicateId) {
      this.errorMessage = `El ID "${this.newShipment.clienteId.trim()}" ya existe. Ingresa un ID diferente.`;
      return;
    }

    const payload: CreateShipmentRequest = {
      ...this.newShipment,
      clienteId: this.newShipment.clienteId.trim(),
      servicioId: selectedServiceId
    };

    this.saving = true;
    this.errorMessage = '';

    this.shipmentsService.createShipment(payload).subscribe({
      next: (shipment) => {
        this.shipments = [shipment, ...this.shipments];
        this.realtimeService.pushActivity({
          category: 'notification',
          shipmentId: shipment.id,
          title: `Nuevo Envío Registrado (${shipment.clienteId})`,
          message: `Tracking #${shipment.trackingNumber} · Destino: ${shipment.direccionDestino}`,
          dedupId: `shipment|${shipment.id}|CREADO`
        });
        this.resetForm();
        this.saving = false;
        this.showModal = false;
        this.changeDetector.detectChanges();
      },
      error: (error) => {
        console.error('Error creando envío:', error);
        this.errorMessage = this.getErrorMessage(
          error,
          'No fue posible registrar el envío.'
        );
        this.saving = false;
        this.changeDetector.detectChanges();
      }
    });
  }

  private resetForm(): void {
    const active = this.activeCatalogServices;
    const defaultServicioId =
      active.length > 0 && active[0].id
        ? active[0].id
        : 0;

    this.newShipment = {
      clienteId: '',
      destinatarioNombre: '',
      destinatarioEmail: '',
      direccionOrigen: '',
      direccionDestino: '',
      servicioId: defaultServicioId
    };
  }

  /* =====================================================
     MODAL DETALLE / 5 PROCESOS Y COMENTARIOS
  ===================================================== */
  openDetailModal(shipment: ShipmentResponse): void {
    this.selectedShipmentForDetail = shipment;
    this.showDetailModal = true;
  }

  closeDetailModal(): void {
    this.showDetailModal = false;
    this.selectedShipmentForDetail = null;
  }

  advanceFromDetail(): void {
    if (!this.selectedShipmentForDetail) return;
    const target = this.selectedShipmentForDetail;
    this.closeDetailModal();
    this.openStatusModal(target);
  }

  getStepIndex(status: ShipmentStatus): number {
    const order: ShipmentStatus[] = [
      'CREADO',
      'ACEPTADO',
      'EN_BODEGA',
      'EN_RUTA',
      'ENTREGADO'
    ];
    return order.indexOf(status);
  }

  isStepCompleted(shipmentStatus: ShipmentStatus, stepKey: ShipmentStatus): boolean {
    const currentIdx = this.getStepIndex(shipmentStatus);
    const stepIdx = this.getStepIndex(stepKey);
    return currentIdx !== -1 && stepIdx <= currentIdx;
  }

  isStepCurrent(shipmentStatus: ShipmentStatus, stepKey: ShipmentStatus): boolean {
    return shipmentStatus === stepKey;
  }

  getStepDate(shipment: ShipmentResponse, stepKey: ShipmentStatus): string {
    if (stepKey === 'CREADO') return this.formatDateTime(shipment.fechaCreacion);
    if (stepKey === 'ACEPTADO') return this.formatDateTime(shipment.fechaAceptacion);
    if (stepKey === 'ENTREGADO') return this.formatDateTime(shipment.fechaEntrega);
    if (this.isStepCompleted(shipment.status, stepKey)) return 'Completado';
    return 'Pendiente';
  }

  /* =====================================================
     MODAL CAMBIO DE ESTADO Y OBSERVACIÓN (SOLO EN RUTA)
  ===================================================== */
  openStatusModal(shipment: ShipmentResponse): void {
    if (!this.canChangeStatus) return;

    const next = this.getNextStatus(shipment.status);
    if (!next) return;

    this.selectedShipmentForStatus = shipment;
    this.nextStatusToApply = next;
    this.statusComment = '';
    this.errorMessage = '';
    this.showStatusModal = true;
  }

  closeStatusModal(): void {
    if (this.saving) return;
    this.showStatusModal = false;
    this.selectedShipmentForStatus = null;
    this.nextStatusToApply = null;
  }

  applyQuickObservation(text: string): void {
    this.statusComment = text;
  }

  confirmStatusChange(): void {
    if (!this.selectedShipmentForStatus || !this.nextStatusToApply) return;

    this.saving = true;
    this.errorMessage = '';

    const appliedStatus = this.nextStatusToApply;
    const commentToSend =
      appliedStatus === 'EN_RUTA' && this.statusComment.trim()
        ? this.statusComment.trim()
        : undefined;

    this.shipmentsService
      .updateStatus(
        this.selectedShipmentForStatus.id,
        appliedStatus,
        commentToSend
      )
      .subscribe({
        next: (updatedShipment) => {
          const index = this.shipments.findIndex(
            item => item.id === updatedShipment.id
          );

          if (index !== -1) {
            this.shipments[index] = updatedShipment;
            this.shipments = [...this.shipments];
          }

          const category = appliedStatus === 'EN_BODEGA' ? 'warehouse' : 'notification';
          const statusLabel = this.getStatusLabel(appliedStatus);
          const obsDetail = commentToSend ? ` · Obs: ${commentToSend}` : '';

          this.realtimeService.pushActivity({
            category,
            shipmentId: updatedShipment.id,
            title: `Actualización de Envío (${updatedShipment.clienteId})`,
            message: `Estado actualizado a ${statusLabel}${obsDetail}`,
            dedupId: `shipment|${updatedShipment.id}|${appliedStatus}`
          });

          this.saving = false;
          this.closeStatusModal();
          this.changeDetector.detectChanges();
        },
        error: (error) => {
          console.error('Error cambiando estado:', error);
          this.errorMessage = this.getErrorMessage(
            error,
            'No fue posible cambiar el estado.'
          );
          this.saving = false;
          this.changeDetector.detectChanges();
        }
      });
  }

  /* =====================================================
     MODAL CANCELAR ENVÍO CON MOTIVO
  ===================================================== */
  openCancelModal(shipment: ShipmentResponse): void {
    if (!this.canChangeStatus && !this.canCreateShipment) return;
    if (shipment.status === 'ENTREGADO' || shipment.status === 'CANCELADO') return;
    this.selectedShipmentForCancel = shipment;
    this.cancelReason = '';
    this.errorMessage = '';
    this.showCancelModal = true;
  }

  closeCancelModal(): void {
    if (this.saving) return;
    this.showCancelModal = false;
    this.selectedShipmentForCancel = null;
    this.cancelReason = '';
  }

  applyQuickCancelReason(reason: string): void {
    this.cancelReason = reason;
  }

  confirmCancelShipment(): void {
    if (!this.selectedShipmentForCancel) return;

    this.saving = true;
    this.errorMessage = '';

    const reasonToSend = this.cancelReason.trim()
      ? this.cancelReason.trim()
      : undefined;

    this.shipmentsService
      .updateStatus(
        this.selectedShipmentForCancel.id,
        'CANCELADO',
        reasonToSend
      )
      .subscribe({
        next: (updatedShipment) => {
          const index = this.shipments.findIndex(
            item => item.id === updatedShipment.id
          );

          if (index !== -1) {
            this.shipments[index] = updatedShipment;
            this.shipments = [...this.shipments];
          }

          if (this.activeGpsShipmentId === updatedShipment.id) {
            this.activeGpsShipmentId = null;
          }

          this.realtimeService.pushActivity({
            category: 'notification',
            shipmentId: updatedShipment.id,
            title: `Envío Cancelado (${updatedShipment.clienteId})`,
            message: reasonToSend
              ? `Motivo: ${reasonToSend}`
              : 'Pedido marcado como Cancelado.',
            dedupId: `shipment|${updatedShipment.id}|CANCELADO`
          });

          this.saving = false;
          this.closeCancelModal();
          this.changeDetector.detectChanges();
        },
        error: (error) => {
          console.error('Error cancelando envío:', error);
          this.errorMessage = this.getErrorMessage(
            error,
            'No fue posible cancelar el envío.'
          );
          this.saving = false;
          this.changeDetector.detectChanges();
        }
      });
  }

  /* =====================================================
     ELIMINAR DE VISTA PEDIDO FINALIZADO
  ===================================================== */
  deleteShipment(shipment: ShipmentResponse): void {
    this.saveDeletedId(shipment.id);
    this.shipments = this.shipments.filter(s => s.id !== shipment.id);
    if (this.activeGpsShipmentId === shipment.id) {
      this.activeGpsShipmentId = null;
    }
    this.realtimeService.pushActivity({
      category: 'notification',
      shipmentId: shipment.id,
      title: `Pedido Archivado (${shipment.clienteId})`,
      message: `Envío #${shipment.trackingNumber} ocultado de la bandeja activa.`,
      dedupId: `archive|${shipment.id}`
    });
    this.changeDetector.detectChanges();
  }

  /* =====================================================
     HELPERS DE FORMATO Y ESTADOS
  ===================================================== */
  getServiceName(servicioId: number): string {
    const found = this.catalogServices.find(
      s => Number(s.id) === Number(servicioId)
    );
    return found?.nombre || found?.name || 'Estándar';
  }

  getStatusLabel(status: ShipmentStatus | null): string {
    switch (status) {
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
        return 'Pendiente';
    }
  }

  getNextStatus(status: ShipmentStatus): ShipmentStatus | null {
    switch (status) {
      case 'CREADO':
        return 'ACEPTADO';
      case 'ACEPTADO':
        return 'EN_BODEGA';
      case 'EN_BODEGA':
        return 'EN_RUTA';
      case 'EN_RUTA':
        return 'ENTREGADO';
      default:
        return null;
    }
  }

  getActionLabel(status: ShipmentStatus): string {
    switch (status) {
      case 'CREADO':
        return 'Confirmar';
      case 'ACEPTADO':
        return 'A sucursal';
      case 'EN_BODEGA':
        return 'Despachar';
      case 'EN_RUTA':
        return 'Entregar';
      case 'ENTREGADO':
        return 'Completado';
      case 'CANCELADO':
        return 'Cancelado';
      default:
        return 'Avanzar';
    }
  }

  formatDate(dateStr?: string | null): string {
    if (!dateStr) return '-';
    const parsed = new Date(dateStr);
    if (Number.isNaN(parsed.getTime())) return dateStr;
    return parsed
      .toLocaleDateString('es-CL', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
      })
      .replace(/\//g, '-');
  }

  formatDateTime(dateStr?: string | null): string {
    if (!dateStr) return 'Pendiente';
    const parsed = new Date(dateStr);
    if (Number.isNaN(parsed.getTime())) return dateStr;
    return parsed
      .toLocaleString('es-CL', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
      .replace(/\//g, '-');
  }

  private getErrorMessage(error: any, fallback: string): string {
    if (error?.status === 502 || error?.status === 503 || error?.status === 504) {
      return 'El servicio está temporalmente no disponible. Intenta nuevamente en unos segundos.';
    }

    const body = error?.error;
    if (body && typeof body === 'object') {
      return body.message || body.detail || body.error || fallback;
    }

    if (typeof body === 'string') {
      const trimmed = body.trim();
      if (trimmed.toLowerCase().includes('<html') || trimmed.toLowerCase().includes('<!doctype')) {
        return fallback;
      }
      return trimmed || fallback;
    }

    return fallback;
  }
}