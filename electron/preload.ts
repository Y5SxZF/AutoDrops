import { contextBridge, ipcRenderer } from 'electron';
import type { AppSettings, AppSnapshot, AutoDropsAPI } from '../shared/types';

const api: AutoDropsAPI = {
  getSnapshot: () => ipcRenderer.invoke('autodrops:getSnapshot'),
  startDeviceAuth: () => ipcRenderer.invoke('autodrops:startDeviceAuth'),
  cancelDeviceAuth: () => ipcRenderer.invoke('autodrops:cancelDeviceAuth'),
  loginWithToken: (token: string) => ipcRenderer.invoke('autodrops:loginWithToken', token),
  logout: () => ipcRenderer.invoke('autodrops:logout'),
  syncNow: () => ipcRenderer.invoke('autodrops:syncNow'),
  startMining: () => ipcRenderer.invoke('autodrops:startMining'),
  stopMining: () => ipcRenderer.invoke('autodrops:stopMining'),
  claimDrop: (dropInstanceID: string) => ipcRenderer.invoke('autodrops:claimDrop', dropInstanceID),
  updateSettings: (partial: Partial<AppSettings>) =>
    ipcRenderer.invoke('autodrops:updateSettings', partial),
  toggleCampaign: (campaignId: string, enabled: boolean) =>
    ipcRenderer.invoke('autodrops:toggleCampaign', campaignId, enabled),
  moveCampaignPriority: (
    campaignId: string,
    direction: 'up' | 'down',
    targetCampaignId?: string,
  ) =>
    ipcRenderer.invoke(
      'autodrops:moveCampaignPriority',
      campaignId,
      direction,
      targetCampaignId,
    ),
  ensureCampaignDetails: (campaignId: string) =>
    ipcRenderer.invoke('autodrops:ensureCampaignDetails', campaignId),
  prioritizeTarkovOnly: () => ipcRenderer.invoke('autodrops:prioritizeTarkovOnly'),
  openExternal: (url: string) => ipcRenderer.invoke('autodrops:openExternal', url),
  clearLogs: () => ipcRenderer.invoke('autodrops:clearLogs'),
  onStateUpdate: (callback: (snapshot: AppSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: AppSnapshot) => {
      callback(snapshot);
    };
    ipcRenderer.on('autodrops:state', handler);
    return () => {
      ipcRenderer.removeListener('autodrops:state', handler);
    };
  },
};

contextBridge.exposeInMainWorld('autoDrops', api);
