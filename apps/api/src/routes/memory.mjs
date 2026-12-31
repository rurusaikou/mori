/**
 * 作用：接收 Extension 产生的用户主动 Moment 与播放事实，并暴露 Memory 健康检查。
 * 身份只由服务端注入，绝不接受请求体中的 userId，避免跨用户写入。
 */
import { json, readRequestJson } from '../http.mjs'

export function createMemoryRoutes({ repository, userId }) {
  return async function handleMemoryRequest(request, response) {
    if (request.method === 'GET' && request.url === '/memory/health') {
      json(request, response, 200, await repository.health())
      return true
    }
    if (!request.url?.startsWith('/memory/')) return false
    if (!repository.available) {
      json(request, response, 503, { error: repository.reason ?? 'Memory repository is unavailable' })
      return true
    }
    if (!userId) {
      json(request, response, 503, { error: 'Memory identity is not configured' })
      return true
    }
    try {
      if (request.method === 'GET' && request.url === '/memory/memories') {
        json(request, response, 200, { memories: await repository.list({ userId, limit: 100 }) })
        return true
      }
      const recommendationMatch = request.method === 'GET' && request.url?.match(/^\/memory\/recommendations\/latest(?:\?trackUri=(.+))?$/u)
      if (recommendationMatch) {
        const trackUri = recommendationMatch[1] ? decodeURIComponent(recommendationMatch[1]) : null
        json(request, response, 200, { recommendation: await repository.getLatestRecommendationEvent({ userId, trackUri }) })
        return true
      }
      if (request.method === 'GET' && request.url === '/memory/taste-profile') {
        json(request, response, 200, { profile: await repository.listTasteProfile({ userId }) })
        return true
      }
      const associationsMatch = request.method === 'GET' && request.url?.match(/^\/memory\/associations\?trackUri=(.+)$/u)
      if (associationsMatch) {
        json(request, response, 200, { associations: await repository.retrieveAssociations({ userId, trackUri: decodeURIComponent(associationsMatch[1]), limit: 25 }) })
        return true
      }
      if (request.method === 'DELETE' && request.url === '/memory/all') {
        json(request, response, 200, await repository.deleteAllForUser({ userId }))
        return true
      }
      const deleteMatch = request.method === 'DELETE' && request.url?.match(/^\/memory\/memories\/([0-9a-f-]+)$/i)
      if (deleteMatch) {
        const deleted = await repository.softDelete({ userId, id: deleteMatch[1] })
        if (deleted && typeof repository.refreshTasteProfile === 'function') await repository.refreshTasteProfile({ userId })
        json(request, response, deleted ? 200 : 404, { deleted })
        return true
      }
      const confirmMatch = request.method === 'POST' && request.url?.match(/^\/memory\/memories\/([0-9a-f-]+)\/confirm$/i)
      if (confirmMatch) {
        const confirmed = await repository.confirmMemory({ userId, id: confirmMatch[1] })
        if (confirmed?.kind === 'preference' && typeof repository.refreshTasteProfile === 'function') await repository.refreshTasteProfile({ userId })
        json(request, response, confirmed ? 200 : 404, { confirmed: Boolean(confirmed), memory: confirmed })
        return true
      }
      const rejectMatch = request.method === 'POST' && request.url?.match(/^\/memory\/memories\/([0-9a-f-]+)\/reject$/i)
      if (rejectMatch) {
        const rejected = await repository.rejectMemory({ userId, id: rejectMatch[1] })
        json(request, response, rejected ? 200 : 404, { rejected: Boolean(rejected), memory: rejected })
        return true
      }
      const body = await readRequestJson(request)
      const updateMatch = request.method === 'PATCH' && request.url?.match(/^\/memory\/memories\/([0-9a-f-]+)$/i)
      if (updateMatch) {
        const updated = await repository.updateMemory({ userId, id: updateMatch[1], content: body.content })
        if (updated?.kind === 'preference' && updated.status === 'confirmed' && typeof repository.refreshTasteProfile === 'function') await repository.refreshTasteProfile({ userId })
        json(request, response, updated ? 200 : 404, { updated: Boolean(updated), memory: updated })
        return true
      }
      if (request.method === 'POST' && request.url === '/memory/moments') {
        const result = await repository.createMoment({ ...body, userId })
        json(request, response, 201, { stored: true, id: result.id })
        return true
      }
      // /memory/music-facts 与 /memory/music-moments 直写入口已删除（M2）：
      // 全仓确认无 Extension 调用方（只有旧测试），它们绕过 Ingestion Gate
      // 与证据校验。长期候选只经 post-turn/consolidation 抽取与显式反馈写入；
      // 用户主动 Moment 走上方 /memory/moments（设计内直达 confirmed）。
      if (request.method === 'POST' && request.url === '/memory/taste-profile/refresh') {
        const profile = await repository.refreshTasteProfile({ userId, updatedAt: body.updatedAt })
        json(request, response, 200, { profile })
        return true
      }
      if (request.method === 'POST' && request.url === '/memory/associations/rebuild') {
        json(request, response, 200, await repository.rebuildAssociations({ userId }))
        return true
      }
      if (request.method === 'POST' && request.url === '/memory/events/listening') {
        const result = await repository.appendListeningEvent({ ...body, userId })
        json(request, response, 202, { stored: true, eventId: result.eventId })
        return true
      }
    } catch (error) {
      json(request, response, error?.statusCode ?? 400, { error: error instanceof Error ? error.message : 'Invalid memory request' })
      return true
    }
    return false
  }
}
