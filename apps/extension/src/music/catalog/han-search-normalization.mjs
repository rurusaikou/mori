// 简繁映射已迁至共享 packages/domain，服务端候选去重（M3）与 Extension
// 目录匹配复用同一份映射，避免两处维护；本文件只保留旧导入路径。
export * from '../../../../../packages/domain/han-search-normalization.mjs'
