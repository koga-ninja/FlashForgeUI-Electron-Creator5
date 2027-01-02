/**
 * @fileoverview Manages single-column / mobile layout for WebUI.
 * Provides a clean vertical stack for narrow screens and mobile devices, with
 * optional Edit Mode up/down reordering that persists independently of the desktop grid.
 */

import { createComponentElement } from './WebUIComponentRegistry.js';

export class WebUIMobileLayoutManager {
  private container: HTMLElement | null = null;
  private isEditMode = false;
  private currentOrder: string[] = [];
  private orderChangeHandler: ((order: string[]) => void) | null = null;

  private readonly defaultOrder = [
    'camera',
    'job-progress',
    'controls',
    'creator5-temperature',
    'temp-control',
    'model-preview',
    'material-station',
    'spoolman-tracker',
    'filtration-tvoc',
  ];

  constructor(private readonly containerSelector: string) {}

  public initialize(): void {
    const element = document.querySelector<HTMLElement>(this.containerSelector);
    if (!element) {
      throw new Error(`Mobile layout container not found: ${this.containerSelector}`);
    }
    this.container = element;
  }

  public load(visibleComponents: string[], customOrder?: string[] | null): void {
    if (!this.container) {
      throw new Error('Mobile layout not initialized');
    }

    this.container.innerHTML = '';

    // Merge saved order with defaults so newly supported components are always included
    const mergedOrder: string[] = [];
    if (Array.isArray(customOrder)) {
      for (const id of customOrder) {
        if (this.defaultOrder.includes(id) && !mergedOrder.includes(id)) {
          mergedOrder.push(id);
        }
      }
    }
    for (const id of this.defaultOrder) {
      if (!mergedOrder.includes(id)) {
        mergedOrder.push(id);
      }
    }
    this.currentOrder = mergedOrder;

    mergedOrder.forEach((componentId) => {
      if (visibleComponents.includes(componentId)) {
        const wrapper = document.createElement('div');
        wrapper.classList.add('mobile-panel-container');
        wrapper.dataset.componentId = componentId;
        wrapper.appendChild(createComponentElement(componentId));
        this.attachReorderControls(wrapper, componentId);
        this.container!.appendChild(wrapper);
      }
    });

    this.container.classList.toggle('edit-mode', this.isEditMode);
    this.updateReorderButtonStates();
  }

  public enableEdit(): void {
    this.isEditMode = true;
    this.container?.classList.add('edit-mode');
    this.updateReorderButtonStates();
  }

  public disableEdit(): void {
    this.isEditMode = false;
    this.container?.classList.remove('edit-mode');
  }

  public getOrder(): string[] {
    if (!this.container) {
      return [...this.currentOrder];
    }
    const domIds = Array.from(
      this.container.querySelectorAll<HTMLElement>(':scope > .mobile-panel-container[data-component-id]')
    )
      .map((el) => el.dataset.componentId || '')
      .filter((id) => id.length > 0);

    // Keep full order including currently hidden/unsupported items so switching features preserves order
    const ordered: string[] = [...domIds];
    for (const id of this.currentOrder) {
      if (!ordered.includes(id)) {
        ordered.push(id);
      }
    }
    for (const id of this.defaultOrder) {
      if (!ordered.includes(id)) {
        ordered.push(id);
      }
    }
    this.currentOrder = ordered;
    return [...ordered];
  }

  public onOrderChange(handler: ((order: string[]) => void) | null): void {
    this.orderChangeHandler = handler;
  }

  public clear(): void {
    if (this.container) {
      this.container.innerHTML = '';
      this.container.classList.remove('edit-mode');
    }
    this.isEditMode = false;
  }

  public showComponent(componentId: string): void {
    const element = this.getComponentElement(componentId);
    if (element) {
      element.classList.remove('hidden');
      this.updateReorderButtonStates();
    }
  }

  public hideComponent(componentId: string): void {
    const element = this.getComponentElement(componentId);
    if (element) {
      element.classList.add('hidden');
      this.updateReorderButtonStates();
    }
  }

  private attachReorderControls(wrapper: HTMLElement, componentId: string): void {
    const header = wrapper.querySelector<HTMLElement>('.panel-header');
    if (!header || header.querySelector('.mobile-reorder-controls')) {
      return;
    }

    const controls = document.createElement('div');
    controls.className = 'mobile-reorder-controls';

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'mobile-reorder-btn';
    upBtn.dataset.direction = 'up';
    upBtn.title = 'Move panel up';
    upBtn.setAttribute('aria-label', 'Move panel up');
    upBtn.textContent = '↑';
    upBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.moveComponent(componentId, -1);
    });

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'mobile-reorder-btn';
    downBtn.dataset.direction = 'down';
    downBtn.title = 'Move panel down';
    downBtn.setAttribute('aria-label', 'Move panel down');
    downBtn.textContent = '↓';
    downBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.moveComponent(componentId, 1);
    });

    controls.appendChild(upBtn);
    controls.appendChild(downBtn);
    header.appendChild(controls);
  }

  private moveComponent(componentId: string, delta: -1 | 1): void {
    if (!this.container) {
      return;
    }
    const visibleWrappers = Array.from(
      this.container.querySelectorAll<HTMLElement>(':scope > .mobile-panel-container:not(.hidden)')
    );
    const currentIndex = visibleWrappers.findIndex((el) => el.dataset.componentId === componentId);
    if (currentIndex === -1) {
      return;
    }
    const targetIndex = currentIndex + delta;
    if (targetIndex < 0 || targetIndex >= visibleWrappers.length) {
      return;
    }

    const currentEl = visibleWrappers[currentIndex];
    const targetEl = visibleWrappers[targetIndex];
    if (delta < 0) {
      this.container.insertBefore(currentEl, targetEl);
    } else {
      this.container.insertBefore(currentEl, targetEl.nextSibling);
    }

    this.updateReorderButtonStates();
    const updatedOrder = this.getOrder();
    this.orderChangeHandler?.(updatedOrder);
  }

  private updateReorderButtonStates(): void {
    if (!this.container) {
      return;
    }
    const visibleWrappers = Array.from(
      this.container.querySelectorAll<HTMLElement>(':scope > .mobile-panel-container:not(.hidden)')
    );
    visibleWrappers.forEach((wrapper, idx) => {
      const upBtn = wrapper.querySelector<HTMLButtonElement>('.mobile-reorder-btn[data-direction="up"]');
      const downBtn = wrapper.querySelector<HTMLButtonElement>('.mobile-reorder-btn[data-direction="down"]');
      if (upBtn) upBtn.disabled = idx === 0;
      if (downBtn) downBtn.disabled = idx === visibleWrappers.length - 1;
    });
  }

  private getComponentElement(componentId: string): HTMLElement | null {
    if (!this.container) return null;
    return this.container.querySelector<HTMLElement>(`[data-component-id="${componentId}"]`);
  }
}
