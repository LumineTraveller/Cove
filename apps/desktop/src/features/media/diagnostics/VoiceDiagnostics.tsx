import { useEffect, useState } from 'react';
import { Radio, X } from '@phosphor-icons/react';
import { interactionTiming } from './interactionTiming';

export function VoiceDiagnostics({ onExport, onClose }: { onExport: () => void; onClose: () => void }) {
  const [stats, setStats] = useState(() => interactionTiming.recentVoice());
  useEffect(() => {
    const timer = setInterval(() => setStats(interactionTiming.recentVoice()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <section className="debug-overlay diagnostics-v2 voice-diagnostics" aria-label="语音调试">
      <header>
        <Radio size={17} weight="fill" />
        语音调试<span>最近 10 秒</span>
        <button className="icon-btn" onClick={onExport} aria-label="导出媒体诊断">导出</button>
        <button className="icon-btn" onClick={onClose} aria-label="关闭语音调试"><X size={14} /></button>
      </header>
      {stats.maxGapMs === null && stats.underruns === null ? (
        <div>等待接收语音数据</div>
      ) : <>
        <div><span>最长收包间隔</span><b>{stats.maxGapMs === null ? '—' : stats.maxGapMs + ' ms'}</b></div>
        <div><span>播放缺样</span><b>{stats.underruns === null ? '—' : stats.underruns + ' 次'}</b></div>
        <div><span>静音填充</span><b>{stats.silentMs === null ? '—' : stats.silentMs + ' ms'}</b></div>
      </>}
    </section>
  );
}
