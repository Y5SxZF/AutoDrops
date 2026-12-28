import type { AutoDropsAPI } from '../shared/types';

declare global {
  interface Window {
    autoDrops: AutoDropsAPI;
  }
}

export {};
