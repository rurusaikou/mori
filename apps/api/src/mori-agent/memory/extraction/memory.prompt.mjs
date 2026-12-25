export const MEMORY_PROMPT_VERSION = 'memory-v0.3'
export const MEMORY_PROMPT = `从 userMessage 中提取用户明确表达的长期音乐偏好（喜欢/不喜欢某歌手、歌曲、风格等），输出 facts 数组；没有则为空数组。
每条 fact：category 为 preference 或 dislike；dimension 取 artist、track、genre、arrangement、vocal、lyrical_expression、tempo、mood 之一；attribute 为偏好对象本身；content 为一句话描述；evidence 逐字复制 userMessage 中的原话片段。
moments 固定输出空数组。只返回 Schema。`
