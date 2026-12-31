/**
 * 作用：渲染 Mori 应用内设置概览，并区分当前状态与规划功能。
 * 输入：当前 PlaybackState。
 * 输出：设置面板 React UI；不直接修改 OAuth 或 Host 技术配置。
 */
import type { MusicPreferenceAnalysisState, MusicPreferenceProfile } from '@mori/domain'
import { useEffect, useState, type ReactNode } from 'react'
import type { PendingMemory } from '../companion/memory-client'
import { MusicPreferencePanel } from './MusicPreferencePanel'
import type { MusicPreferenceView } from './MusicPreferencePanel'

type Props = {
  spotifyConnected: boolean
  getMusicPreference: () => Promise<MusicPreferenceAnalysisState>
  analyzeMusicPreference: () => Promise<MusicPreferenceProfile>
  view: 'settings' | 'preference'
  preferenceView: MusicPreferenceView
  onOpenPreference: () => void
  onPreferenceViewChange: (view: MusicPreferenceView) => void
  getPendingMemories: () => Promise<PendingMemory[]>
  confirmMemory: (id: string) => Promise<PendingMemory[]>
  deleteMemory: (id: string) => Promise<PendingMemory[]>
  rejectMemory: (id: string) => Promise<PendingMemory[]>
  updateMemory: (id: string, content: string) => Promise<PendingMemory[]>
}

export function SettingsPanel({ spotifyConnected, getMusicPreference, analyzeMusicPreference, view, preferenceView, onOpenPreference, onPreferenceViewChange, getPendingMemories, confirmMemory, deleteMemory, rejectMemory, updateMemory }: Props) {
  const spotifyStatus = spotifyConnected ? '已连接' : '尚未连接'

  if (view === 'preference') return <MusicPreferencePanel getState={getMusicPreference} analyze={analyzeMusicPreference} view={preferenceView} onViewChange={onPreferenceViewChange} />

  return <section className="settings-panel" aria-label="Mori 设置">
    <SettingsGroup title="音乐服务">
      <SettingsRow title="Spotify" description={spotifyStatus} />
      <SettingsRow title="音乐品味" description="分析节奏、能量、律动与声音质感" onClick={onOpenPreference} />
    </SettingsGroup>
    <SettingsGroup title="数据与隐私">
      <PendingMemories getPendingMemories={getPendingMemories} confirmMemory={confirmMemory} deleteMemory={deleteMemory} rejectMemory={rejectMemory} updateMemory={updateMemory} />
      <SettingsRow title="数据管理" description="查看、导出或删除 Mori 数据" planned />
    </SettingsGroup>
    <SettingsGroup title="关于">
      <SettingsRow title="Mori" description="浏览器里的 AI 音乐知音伙伴" />
    </SettingsGroup>
  </section>
}

function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return <section className="settings-group"><h2>{title}</h2><div>{children}</div></section>
}

function SettingsRow({ title, description, planned = false, onClick }: { title: string; description: string; planned?: boolean; onClick?: () => void }) {
  const content = <>
    <span><strong>{title}</strong><small>{description}</small></span>
    {planned ? <span className="settings-badge">规划中</span> : onClick ? <span className="settings-chevron">›</span> : null}
  </>
  return onClick ? <button type="button" className="settings-row settings-row-button" onClick={onClick}>{content}</button> : <div className="settings-row">{content}</div>
}

// candidate 记忆确认区：Mori 对话中从不主动问，只在这里由用户确认或删除。
function PendingMemories({ getPendingMemories, confirmMemory, deleteMemory, rejectMemory, updateMemory }: Pick<Props, 'getPendingMemories' | 'confirmMemory' | 'deleteMemory' | 'rejectMemory' | 'updateMemory'>) {
  const [memories, setMemories] = useState<PendingMemory[] | null>(null)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<{ id: string; content: string } | null>(null)
  useEffect(() => {
    let cancelled = false
    getPendingMemories()
      .then((items) => { if (!cancelled) setMemories(items) })
      .catch(() => { if (!cancelled) { setMemories([]); setError('暂时连不上记忆服务') } })
    return () => { cancelled = true }
  }, [getPendingMemories])
  if (memories === null) return <SettingsRow title="待确认记忆" description="加载中…" />
  if (!memories.length) return <SettingsRow title="待确认记忆" description={error || '没有待确认的记忆'} />
  return <div>
    <SettingsRow title="待确认记忆" description={`${memories.length} 条等你确认，确认后 Mori 才会当作事实使用`} />
    {memories.map((memory) => <div key={memory.id} className="settings-row">
      {editing?.id === memory.id
        ? <span>
            <input value={editing.content} onChange={(event) => setEditing({ id: memory.id, content: event.target.value })} aria-label="修改记忆内容" />
            <button type="button" onClick={() => void updateMemory(memory.id, editing.content).then((items) => { setMemories(items); setEditing(null) })}>保存</button>
            <button type="button" onClick={() => setEditing(null)}>取消</button>
          </span>
        : <>
            <span><strong>{memory.content}</strong></span>
            <span>
              <button type="button" onClick={() => void confirmMemory(memory.id).then(setMemories)}>确认</button>
              <button type="button" onClick={() => setEditing({ id: memory.id, content: memory.content })}>修改</button>
              <button type="button" onClick={() => void rejectMemory(memory.id).then(setMemories)}>拒绝</button>
              <button type="button" onClick={() => void deleteMemory(memory.id).then(setMemories)}>删除</button>
            </span>
          </>}
    </div>)}
  </div>
}
