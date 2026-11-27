const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktop", {
  getBrowserStatus: () => ipcRenderer.invoke("creator-state"),
  setBrowserExpanded: (expanded) => ipcRenderer.invoke("creator-browser-expanded", expanded),
  getAiSettings: () => ipcRenderer.invoke("studio-settings"),
  saveAiSettings: (settings) => ipcRenderer.invoke("studio-save-settings", settings),
  getDraft: () => ipcRenderer.invoke("studio-draft"),
  saveDraft: (draft) => ipcRenderer.invoke("studio-save-draft", draft),
  getDraftAssets: () => ipcRenderer.invoke("studio-draft-assets"),
  saveDraftAssets: (payload) => ipcRenderer.invoke("studio-save-draft-assets", payload),
  clearDraft: () => ipcRenderer.invoke("studio-clear-draft"),
  getTrendSnapshot: () => ipcRenderer.invoke("studio-trends"),
  saveTrendSnapshot: (payload) => ipcRenderer.invoke("studio-save-trends", payload),
  chooseImages: () => ipcRenderer.invoke("studio-choose-images"),
  saveImage: (payload) => ipcRenderer.invoke("studio-save-image", payload),
  listKnowledge: () => ipcRenderer.invoke("knowledge-list"),
  saveKnowledgeLibrary: (library) => ipcRenderer.invoke("knowledge-save-library", library),
  saveKnowledgeDocuments: (payload) => ipcRenderer.invoke("knowledge-save-documents", payload),
  deleteKnowledge: (payload) => ipcRenderer.invoke("knowledge-delete", payload),
  planAi: (payload) => ipcRenderer.invoke("ai-plan", payload),
  reviewAi: (payload) => ipcRenderer.invoke("ai-review", payload),
  rewriteAi: (payload) => ipcRenderer.invoke("ai-rewrite", payload),
  fetchTrends: (payload) => ipcRenderer.invoke("ai-trends", payload),
  researchTopic: (payload) => ipcRenderer.invoke("ai-research", payload),
  testAi: (kind, config) => ipcRenderer.invoke("ai-test", { kind, config }),
  generateImage: (payload) => ipcRenderer.invoke("ai-generate-image", payload),
  fillCreator: (payload) => ipcRenderer.invoke("creator-fill", payload),
  publishCreator: (payload) => ipcRenderer.invoke("creator-publish", payload),
  applyMusic: (payload) => ipcRenderer.invoke("creator-apply-music", payload),
  onStatus: (handler) => {
    const listener = (_event, status) => handler(status);
    ipcRenderer.on("creator-status", listener);
    return () => ipcRenderer.removeListener("creator-status", listener);
  }
});
