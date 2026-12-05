const { contextBridge, ipcRenderer } = require('electron');
const invoke = name => async (...args) => {
  const reply = await ipcRenderer.invoke('studio:' + name, ...args);
  if (reply.error) throw new Error(reply.error);
  return reply.data;
};
contextBridge.exposeInMainWorld('studio', Object.freeze({
  snapshot: invoke('snapshot'), add: invoke('add'), import: invoke('import'), permission: invoke('permission'),
  activity: invoke('activity'),
  taskSnapshot: invoke('taskSnapshot'), taskEnable: invoke('taskEnable'), taskAdd: invoke('taskAdd'),
  taskRemove: invoke('taskRemove'), taskDecision: invoke('taskDecision'), taskCancel: invoke('taskCancel'), taskPick: invoke('taskPick'),
  onTaskPending: callback => { ipcRenderer.on('studio:task-pending', () => callback()); },
  checkForUpdate: invoke('checkForUpdate'),
  remove: invoke('remove'), copyId: invoke('copyId'), saveSettings: invoke('saveSettings'), clearToken: invoke('clearToken'),
  setupManualClient: invoke('setupManualClient'), copyManualCredential: invoke('copyManualCredential'),
  startDiagnostics: invoke('startDiagnostics'), copyDiagnostics: invoke('copyDiagnostics'),
  revoke: invoke('revoke'), start: invoke('start'), stop: invoke('stop'), quit: invoke('quit'), action: invoke('action'), resources: invoke('resources'),
  onStatus: callback => { ipcRenderer.on('studio:status', (_, status) => callback(status)); },
}));
