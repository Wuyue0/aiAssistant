export const SystemService = {
  getHealth() {
    return {
      status: 'ok',
      service: 'enterprise-ai-assistant',
      timestamp: new Date().toISOString(),
    }
  },
}
