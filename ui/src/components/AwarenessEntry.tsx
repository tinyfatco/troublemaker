import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { debugStream, summarizeToolCall } from '../streamDebug';
import { getToolDetail, getToolStatus, getToolStatusText, getToolTitle } from '../toolDisplay';
import {
  isToolDetailsExpanded,
  shouldAutoCollapseToolDetails,
  shouldAutoOpenToolDetails,
  TOOL_AUTO_COLLAPSE_DELAY_MS,
  shouldStickToolOutputToBottom,
} from '../toolExpansion';
import { getThinkingPreview } from '../thinkingDisplay';
import { parseOperatorControlEvent, type OperatorControlEvent } from '../operatorControlEvents';
import { getAmbientDisplayLines } from '../ambientDisplay';
import { shouldRenderContinuationPlaceholder, shouldRenderStreamingPlaceholder, stripSessionContext } from '../streamingCursor';
import type { AwarenessEntry as AwarenessEntryType, ContentBlock, ToolCallContent, ToolOutputContent, ToolResultContent } from '../types';
import { ChannelBadge } from './ChannelBadge';
import { Markdown } from './Markdown';
import { ChatImage } from './ChatImage';
import { parseWebsitePaintMessage, websitePaintElementLabel, type WebsitePaintRequest } from '../websitePaint';
import { isAppRoutine } from '../eventLabel';

function formatTime(ts: string): string {
  try {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch { return ''; }
}

function WebsitePaintCard({ request, rawText, onExpandingContent }: { request: WebsitePaintRequest; rawText: string; onExpandingContent?: () => void }) {
  const [imageMissing, setImageMissing] = useState(!request.imageId);

  const isMarkup = request.kind === 'markup';
  const chips = request.elements.filter((element) => element.text || element.tag).slice(0, 6);

  return (
    <div className={`websitepaint-card ${isMarkup ? 'is-markup' : 'is-canvas'}${request.composite ? ' is-composite' : ''}`}>
      <div className="websitepaint-card-bar">
        <span className="websitepaint-card-dots" aria-hidden="true"><i /><i /><i /></span>
        <span className="websitepaint-card-address">
          {request.site}
          {request.pagePath && request.pagePath !== '/' && <span className="websitepaint-card-path">{request.pagePath}</span>}
        </span>
        <span className="websitepaint-card-kind">{isMarkup ? 'Marked up' : 'Painted'}</span>
      </div>
      {!imageMissing && request.imageId && (
        <div className="websitepaint-card-stage">
          <ChatImage
            source={{ kind: 'paint', id: request.imageId }}
            alt={request.composite ? 'The page with the marks drawn on top' : isMarkup ? 'Marks drawn on the page' : 'Painted canvas'}
            caption=""
            className="websitepaint-card-image"
            onMissing={() => setImageMissing(true)}
            onSettled={onExpandingContent}
          />
        </div>
      )}
      {request.note && <p className="websitepaint-card-note">{request.note}</p>}
      {chips.length > 0 && (
        <div className="websitepaint-card-chips">
          {chips.map((element, i) => (
            <span key={i} className="websitepaint-card-chip">{websitePaintElementLabel(element)}</span>
          ))}
        </div>
      )}
      <details className="websitepaint-card-raw">
        <summary>What the agent received</summary>
        <pre>{rawText}</pre>
      </details>
    </div>
  );
}

interface AwarenessEntryProps {
  entry: AwarenessEntryType;
  onExpandingContent?: () => void;
  showChannels?: boolean;
}

function EventEntry({ channel, label, description, fullDescription, showChannels = true, timestamp }: {
  channel?: string;
  label: string;
  description: string;
  fullDescription?: string;
  showChannels?: boolean;
  timestamp?: string;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="awareness-entry event-entry">
      <div className="event-header">
        {showChannels && channel && <ChannelBadge channel={channel} />}
        <span className="event-icon">{'\u25C6'}</span>
        <span className="event-name">{label}</span>
        {timestamp && <span className="entry-timestamp">{formatTime(timestamp)}</span>}
      </div>
      {description && (
        <div
          className={`event-desc ${fullDescription ? 'expandable' : ''}`}
          onClick={fullDescription ? () => setExpanded(!expanded) : undefined}
        >
          {expanded ? fullDescription : description}
        </div>
      )}
    </div>
  );
}

function OperatorControlEntry({ event, timestamp }: { event: OperatorControlEvent; timestamp?: string }) {
  const label = getOperatorEventLabel(event);

  return (
    <div className="awareness-entry operator-control-entry">
      <div className="event-header">
        {timestamp && <span className="entry-timestamp">{formatTime(timestamp)}</span>}
        <span className="operator-control-mark" aria-hidden="true" />
        <span className="event-name">{label}</span>
        {event.kind === 'configured' && <span className="operator-control-target">{event.target}</span>}
        {event.kind === 'assigned' && <span className="operator-control-target">{event.title}</span>}
      </div>
      {event.kind === 'configured' && (
        <div className="operator-control-detail">
          {event.value && <span className="operator-control-value">{event.value}</span>}
          {event.previousValue && <span className="operator-control-previous">was {event.previousValue}</span>}
          {!event.value && event.note && <span>{event.note}</span>}
        </div>
      )}
      {event.kind === 'message' && event.text && (
        <div className="operator-control-detail">{event.text}</div>
      )}
      {event.kind === 'assigned' && event.note && (
        <div className="operator-control-detail">{event.note}</div>
      )}
    </div>
  );
}

function getOperatorEventLabel(event: OperatorControlEvent): string {
  if (event.kind === 'configured') return 'settings updated';
  if (event.kind === 'assigned') return 'brief assigned';
  return 'operator message';
}

function ToolCallGroup({ children }: { children: ReactNode }) {
  return (
    <div className="awareness-entry tool-call-group">
      {children}
    </div>
  );
}

function ToolCallBlock({ block, isRunning, collapseAutoDetails, output, result, onExpandingContent }: {
  block: ToolCallContent;
  isRunning?: boolean;
  collapseAutoDetails?: boolean;
  output?: ToolOutputContent;
  result?: ToolResultContent;
  onExpandingContent?: () => void;
}) {
  const args = block.arguments || {};
  const detailFrames = buildToolDetailFrames(args);
  const hasArgs = detailFrames.length > 0;
  const liveOutputText = output?.text ? String(output.text) : '';
  const resultText = result ? String(result.result ?? '') : liveOutputText;
  const hasOutputMeta = typeof output?.pid === 'number';
  const hasDetails = hasArgs || !!resultText || hasOutputMeta;
  const [manualDetailsOpen, setManualDetailsOpen] = useState(false);
  const [autoDetailsOpen, setAutoDetailsOpen] = useState(() => shouldAutoOpenToolDetails(hasDetails, isRunning));
  const autoExpandedRef = useRef(autoDetailsOpen);
  const autoCollapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const status = getToolStatus(!!isRunning, result);
  const statusText = getToolStatusText(status, result);
  const title = getToolTitle(block);
  const detail = getToolDetail(block);
  const detailsOpen = isToolDetailsExpanded(hasDetails, manualDetailsOpen, autoDetailsOpen);
  const debugSignature = useMemo(() => JSON.stringify({
    id: block.id,
    name: block.name,
    status,
    argKeys: Object.keys(args),
    title,
    detail,
    resultLen: resultText.length,
    liveOutputLen: liveOutputText.length,
    pid: output?.pid,
    isRunning: !!isRunning,
  }), [args, block.id, block.name, detail, isRunning, liveOutputText.length, output?.pid, resultText.length, status, title]);

  useEffect(() => {
    return () => {
      if (autoCollapseTimerRef.current) clearTimeout(autoCollapseTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (autoCollapseTimerRef.current) {
      clearTimeout(autoCollapseTimerRef.current);
      autoCollapseTimerRef.current = null;
    }

    if (!hasDetails) {
      autoExpandedRef.current = false;
      setAutoDetailsOpen(false);
      setManualDetailsOpen(false);
      return;
    }

    if (shouldAutoOpenToolDetails(hasDetails, isRunning)) {
      if (!autoDetailsOpen) onExpandingContent?.();
      autoExpandedRef.current = true;
      setAutoDetailsOpen(true);
      return;
    }

    if (shouldAutoCollapseToolDetails(autoExpandedRef.current, isRunning, collapseAutoDetails)) {
      autoCollapseTimerRef.current = setTimeout(() => {
        autoExpandedRef.current = false;
        setAutoDetailsOpen(false);
        autoCollapseTimerRef.current = null;
      }, TOOL_AUTO_COLLAPSE_DELAY_MS);
    }
  }, [autoDetailsOpen, collapseAutoDetails, hasDetails, isRunning, onExpandingContent]);

  useEffect(() => {
    debugStream('render:tool-call', {
      signature: debugSignature,
      toolCall: summarizeToolCall(block),
      title,
      detail,
      status,
      statusText,
      resultLen: resultText.length,
      liveOutputLen: liveOutputText.length,
      pid: output?.pid,
    });
  }, [block, debugSignature, detail, liveOutputText.length, output?.pid, resultText.length, status, statusText, title]);

  const statusIcon = status === 'running'
    ? <span className="tool-spinner" />
    : status === 'error'
      ? <span className="tool-status-icon error">!</span>
      : <span className="tool-status-icon success">{'\u2713'}</span>;

  return (
    <div className={`tool-call-row ${status}`}>
      <button
        className="tool-call-main"
        onClick={() => {
          if (!hasDetails) return;
          if (!detailsOpen) onExpandingContent?.();
          setManualDetailsOpen(!detailsOpen);
        }}
        aria-expanded={detailsOpen}
        disabled={!hasDetails}
      >
        {statusIcon}
        <span className="tool-call-copy">
          <span className="tool-title">{title}</span>
          {detail && <span className="tool-subtitle">{detail}</span>}
        </span>
        {statusText && <span className="tool-result-summary">{statusText}</span>}
        {hasDetails && <span className={`tool-caret ${detailsOpen ? 'open' : ''}`} aria-hidden="true">&gt;</span>}
      </button>

      {hasDetails && (
        <div className={`tool-accordion ${detailsOpen ? 'open' : 'closed'}`} aria-hidden={!detailsOpen}>
          <div className="tool-accordion-inner">
            {hasArgs && (
              <div className="tool-detail-section">
                {detailFrames.map((frame, index) => (
                  <ToolDetailFrame
                    key={`${frame.kind}-${index}`}
                    text={frame.text}
                    chips={frame.chips}
                    kind={frame.kind}
                  />
                ))}
              </div>
            )}
            {(resultText || hasOutputMeta) && (
              <div className="tool-detail-section">
                <ToolDetailFrame
                  text={resultText}
                  placeholder={isRunning ? 'waiting for output...' : ''}
                  chips={buildOutputChips(output, result)}
                  kind="output"
                  follow={!!isRunning}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

interface ToolDetailChip {
  label?: string;
  value: string;
  tone?: 'accent' | 'muted' | 'error';
}

interface ToolDetailFrameModel {
  text: string;
  kind: 'code' | 'text' | 'output';
  chips: ToolDetailChip[];
}

function ToolDetailFrame({ text, placeholder, chips, kind, follow = false }: {
  text: string;
  placeholder?: string;
  chips: ToolDetailChip[];
  kind: ToolDetailFrameModel['kind'];
  /** Keep the box scrolled to its newest line while output streams in, unless the reader scrolled up. */
  follow?: boolean;
}) {
  const displayText = text || placeholder || '';
  const preRef = useRef<HTMLPreElement>(null);
  const stuckToBottomRef = useRef(true);

  useLayoutEffect(() => {
    const el = preRef.current;
    if (!el || !follow || !stuckToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [displayText, follow]);

  return (
    <div className={`tool-detail-frame ${kind}`}>
      {chips.length > 0 && (
        <div className="tool-detail-chips" aria-label="tool metadata">
          {chips.map((chip, index) => (
            <span className={`tool-detail-chip ${chip.tone || 'muted'}`} key={`${chip.label || 'chip'}-${chip.value}-${index}`}>
              {chip.label && <span className="tool-detail-chip-label">{chip.label}</span>}
              <span className="tool-detail-chip-value">{chip.value}</span>
            </span>
          ))}
        </div>
      )}
      {displayText && (
        <pre
          className={`tool-detail-text ${text ? '' : 'placeholder'}`}
          onScroll={(event) => {
            const el = event.currentTarget;
            stuckToBottomRef.current = shouldStickToolOutputToBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
          }}
          ref={preRef}
        >
          {displayText}
        </pre>
      )}
    </div>
  );
}

function buildToolDetailFrames(args: Record<string, unknown>): ToolDetailFrameModel[] {
  const entries = Object.entries(args);
  if (entries.length === 0) return [];

  const consumed = new Set<string>();
  const primary = findPrimaryToolDetail(args);
  const chips = buildArgumentChips(args, primary?.key);

  if (primary) {
    consumed.add(primary.key);
  }
  for (const key of ['label', 'timeout', 'offset', 'limit', 'path', 'file', 'filePath', 'targetPath', 'channel', 'url']) {
    if (key in args) consumed.add(key);
  }

  const frames: ToolDetailFrameModel[] = [];
  if (primary) {
    frames.push({
      text: primary.text,
      kind: primary.kind,
      chips,
    });
  } else if (chips.length > 0) {
    frames.push({ text: '', kind: 'code', chips });
  }

  const remaining = Object.fromEntries(entries.filter(([key]) => !consumed.has(key)));
  if (Object.keys(remaining).length > 0) {
    frames.push({
      text: JSON.stringify(remaining, null, 2),
      kind: 'code',
      chips: [{ label: 'extra', value: `${Object.keys(remaining).length}` }],
    });
  }

  if (frames.length === 0) {
    frames.push({ text: JSON.stringify(args, null, 2), kind: 'code', chips: [] });
  }

  return frames;
}

function findPrimaryToolDetail(args: Record<string, unknown>): { key: string; text: string; kind: 'code' | 'text' } | null {
  const candidates: Array<{ key: string; kind: 'code' | 'text' }> = [
    { key: 'command', kind: 'code' },
    { key: 'cmd', kind: 'code' },
    { key: 'content', kind: 'code' },
    { key: 'newContent', kind: 'code' },
    { key: 'text', kind: 'text' },
    { key: 'message', kind: 'text' },
    { key: 'path', kind: 'code' },
    { key: 'file', kind: 'code' },
    { key: 'filePath', kind: 'code' },
    { key: 'targetPath', kind: 'code' },
    { key: 'url', kind: 'code' },
    { key: 'query', kind: 'text' },
    { key: 'pattern', kind: 'code' },
  ];

  for (const candidate of candidates) {
    const value = args[candidate.key];
    if (typeof value === 'string' && value.trim()) {
      return { key: candidate.key, text: value, kind: candidate.kind };
    }
  }
  return null;
}

function buildArgumentChips(args: Record<string, unknown>, primaryKey?: string): ToolDetailChip[] {
  const chips: ToolDetailChip[] = [];
  const add = (label: string, value: unknown, tone: ToolDetailChip['tone'] = 'muted') => {
    if (value === undefined || value === null || value === '') return;
    chips.push({ label, value: compactChipValue(value), tone });
  };

  addPrimaryKindChip(primaryKey, chips);

  if (typeof args.timeout === 'number') {
    add('timeout', `${args.timeout}s`, 'accent');
  }
  if (typeof args.offset === 'number' || typeof args.limit === 'number') {
    const start = typeof args.offset === 'number' ? args.offset : 1;
    const end = typeof args.limit === 'number' ? start + args.limit : undefined;
    add('lines', end ? `${start}-${end}` : `${start}+`);
  }

  const pathKey = ['path', 'file', 'filePath', 'targetPath'].find((key) => key !== primaryKey && typeof args[key] === 'string');
  if (pathKey) add(humanizeKey(pathKey), args[pathKey]);
  if (primaryKey !== 'channel' && typeof args.channel === 'string') add('channel', args.channel);
  if (primaryKey !== 'url' && typeof args.url === 'string') add('url', args.url);

  return chips;
}

function addPrimaryKindChip(primaryKey: string | undefined, chips: ToolDetailChip[]) {
  if (!primaryKey) return;
  const label = ['command', 'cmd'].includes(primaryKey)
    ? 'command'
    : ['content', 'newContent'].includes(primaryKey)
      ? 'content'
      : ['path', 'file', 'filePath', 'targetPath'].includes(primaryKey)
        ? 'path'
        : humanizeKey(primaryKey);
  chips.push({ value: label, tone: 'muted' });
}

function buildOutputChips(output?: ToolOutputContent, result?: ToolResultContent): ToolDetailChip[] {
  const chips: ToolDetailChip[] = [];
  if (typeof output?.pid === 'number') chips.push({ label: 'pid', value: String(output.pid), tone: 'accent' });
  if (result?.isError) chips.push({ value: 'error', tone: 'error' });
  else if (result) chips.push({ value: 'result', tone: 'muted' });
  else if (output?.stream) chips.push({ value: output.stream, tone: 'muted' });
  return chips;
}

function compactChipValue(value: unknown): string {
  const raw = typeof value === 'string' ? value : String(value);
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (compact.length <= 42) return compact;
  return `${compact.slice(0, 39)}...`;
}

function StructuredValue({ value, name, depth = 0 }: { value: unknown; name?: string; depth?: number }) {
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="structured-empty">[]</span>;
    return (
      <div className={`structured-value structured-array depth-${Math.min(depth, 3)}`}>
        {value.map((item, index) => (
          <div className="structured-row" key={index}>
            <span className="structured-key">{index}</span>
            <StructuredValue value={item} depth={depth + 1} />
          </div>
        ))}
      </div>
    );
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return <span className="structured-empty">{'{}'}</span>;
    return (
      <div className={`structured-value structured-object depth-${Math.min(depth, 3)}`}>
        {entries.map(([key, item]) => (
          <div className="structured-row" key={key}>
            <span className="structured-key">{humanizeKey(key)}</span>
            <StructuredValue value={item} name={key} depth={depth + 1} />
          </div>
        ))}
      </div>
    );
  }

  if (typeof value === 'string') {
    if (value.includes('\n') || value.length > 120) {
      return <pre className="structured-string-block">{value}</pre>;
    }
    return <code className={isCodeLikeKey(name) ? 'structured-code' : 'structured-string'}>{value}</code>;
  }

  if (typeof value === 'number') return <span className="structured-number">{value}</span>;
  if (typeof value === 'boolean') return <span className="structured-boolean">{String(value)}</span>;
  if (value === null) return <span className="structured-null">null</span>;
  if (value === undefined) return <span className="structured-null">undefined</span>;
  return <span className="structured-string">{String(value)}</span>;
}

function humanizeKey(key: string): string {
  return key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
}

function isCodeLikeKey(key?: string): boolean {
  return !!key && ['path', 'file', 'filePath', 'targetPath', 'command', 'cmd', 'url'].includes(key);
}

function getToolResultId(result: ToolResultContent): string {
  const raw = result as ToolResultContent & {
    tool_call_id?: string;
    toolUseId?: string;
    tool_use_id?: string;
  };
  return String(raw.toolCallId || raw.tool_call_id || raw.toolUseId || raw.tool_use_id || '');
}

function getToolOutputId(output: ToolOutputContent): string {
  const raw = output as ToolOutputContent & {
    tool_call_id?: string;
    toolUseId?: string;
    tool_use_id?: string;
  };
  return String(raw.toolCallId || raw.tool_call_id || raw.toolUseId || raw.tool_use_id || '');
}

function ToolResultBlock({ content, isError, onExpandingContent }: {
  content: string;
  isError?: boolean;
  onExpandingContent?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const preview = content.length > 90 ? content.substring(0, 90) + '...' : content;

  return (
    <div className={`awareness-tool-result ${isError ? 'error' : ''}`}>
      <button
        className="tool-result-toggle"
        onClick={() => {
          if (!expanded) onExpandingContent?.();
          setExpanded(!expanded);
        }}
        aria-expanded={expanded}
      >
        <span className={`tool-caret ${expanded ? 'open' : ''}`} aria-hidden="true">&gt;</span>
        <span className="tool-result-preview">{preview || (isError ? 'error' : 'output')}</span>
      </button>
      {expanded && (
        <div className="tool-accordion">
          <pre className="tool-output-pre">{content}</pre>
        </div>
      )}
    </div>
  );
}

export const AwarenessEntryComponent = memo(function AwarenessEntryComponent({ entry, onExpandingContent, showChannels = true }: AwarenessEntryProps) {
  if (entry.type === 'session') return null;
  if (!entry.content || !Array.isArray(entry.content)) return null;

  // Orphan tool results are rare after stream normalization, but keep a
  // fallback so unmatched output is never silently dropped.
  if (entry.role === 'toolResult') {
    const results = entry.content.filter((c) => c.type === 'toolResult');
    if (results.length === 0) return null;

    return (
      <div className="awareness-entry tool-result-entry">
        {results.map((r, i) => (
          <ToolResultBlock
            key={i}
            content={'result' in r ? String(r.result) : ''}
            isError={'isError' in r ? r.isError : false}
            onExpandingContent={onExpandingContent}
          />
        ))}
      </div>
    );
  }

  // User messages
  if (entry.role === 'user') {
    const text = entry.strippedText || extractText(entry.content);
    const operatorEvent = parseOperatorControlEvent({
      channel: entry.channel,
      userName: entry.userName,
      text,
    });
    if (operatorEvent) {
      if (operatorEvent.kind === 'configured' && operatorEvent.isNoop) return null;
      return <OperatorControlEntry event={operatorEvent} timestamp={entry.timestamp} />;
    }

    // Attention triggers (heartbeat, scheduled) — compact indicator
    // Formats: [ATTENTION:name:type:cron] [source] label OR legacy [EVENT:...]
    const eventMatch = text.match(/^\[(?:EVENT|ATTENTION):([^:\]]+)[^\]]*\]\s*(?:\[([^\]]+)\]\s*)?([\s\S]*)$/);
    if (eventMatch) {
      const eventFile = eventMatch[1].replace(/\.json$/, ''); // e.g. "daily-5am-checkin"
      const eventSource = eventMatch[2]; // e.g. "heartbeat" (optional)
      const eventDesc = (eventMatch[3] || '').trim();
      const routine = isAppRoutine(eventFile);
      const label = routine ? 'Routine' : eventSource || eventFile;
      // Heartbeat events always show as heartbeat channel, regardless of target channelId
      const displayChannel = (eventFile === 'heartbeat' || eventSource === 'heartbeat') ? 'heartbeat' : entry.channel;
      // Truncate long descriptions to first sentence
      const shortDesc = eventDesc.length > 60 ? eventDesc.substring(0, 60) + '...' : eventDesc;
      return (
        <EventEntry
          channel={displayChannel}
          label={label}
          description={shortDesc}
          fullDescription={eventDesc.length > 60 ? eventDesc : undefined}
          showChannels={showChannels && !routine}
          timestamp={routine ? entry.timestamp : undefined}
        />
      );
    }

    // System actions (/model, /compact, etc.) — compact inline indicator
    if (entry.isSystemAction) {
      // e.g. "/model → fireworks/minimax-m2p5" or "/compact 437 → 12 messages"
      const actionText = text.startsWith('/') ? text : text;
      const cmdMatch = actionText.match(/^(\/\w+)\s*(.*)/);
      const cmd = cmdMatch ? cmdMatch[1] : '/action';
      const detail = cmdMatch ? cmdMatch[2] : actionText;

      return (
        <div className="awareness-entry system-action-entry">
          <div className="event-header">
            {entry.timestamp && <span className="entry-timestamp">{formatTime(entry.timestamp)}</span>}
            <span className="system-action-cmd">{cmd}</span>
            {detail && <span className="system-action-detail">{detail}</span>}
          </div>
        </div>
      );
    }

    // Ambient engagement — show only the unseen conversation line(s), not the model-only prompt wrapper.
    if (entry.isAmbient) {
      const convoLines = getAmbientDisplayLines(text);

      return (
        <div className="awareness-entry ambient-entry">
          <div className="event-header">
            {showChannels && entry.channel && <ChannelBadge channel={entry.channel} />}
            <span className="event-icon">{'\u25C8'}</span>
            <span className="event-name">ambient</span>
          </div>
          {convoLines.length > 0 && (
            <div className="ambient-conversation">
              {convoLines.map((line, i) => (
                <div key={i} className="ambient-line">{line}</div>
              ))}
            </div>
          )}
        </div>
      );
    }

    const websitePaint = parseWebsitePaintMessage(text);
    return (
      <div className={`awareness-entry user-entry ${entry.channel === 'web' ? 'web-user-entry' : ''}`}>
        <div className="awareness-meta">
          {entry.timestamp && <span className="entry-timestamp">{formatTime(entry.timestamp)}</span>}
          {showChannels && entry.channel && <ChannelBadge channel={entry.channel} />}
          {entry.userName && <span className="awareness-username">{(entry.channel === 'web' && (entry.userName === 'user' || entry.userName === 'web-user')) ? 'you' : entry.userName}</span>}
        </div>
        {websitePaint
          ? <WebsitePaintCard request={websitePaint} rawText={text} onExpandingContent={onExpandingContent} />
          : <div className="awareness-user-text">{text}</div>}
        {entry.steeringProjection?.state === 'accepted' && (
          <div className="awareness-steering-status">queued · steered</div>
        )}
      </div>
    );
  }

  // Assistant messages
  if (entry.role === 'assistant') {
    const thinkingBlocks = entry.content.filter((c) => c.type === 'thinking');
    const textBlocks = entry.content.filter((c) => c.type === 'text');
    const toolCallBlocks = entry.content.filter((c) => c.type === 'toolCall') as ToolCallContent[];
    const toolOutputs = entry.content.filter((c) => c.type === 'toolOutput') as ToolOutputContent[];
    const toolResults = entry.content.filter((c) => c.type === 'toolResult') as ToolResultContent[];
    const rawText = textBlocks.map((c) => c.type === 'text' ? c.text : '').join('').trim();
    const hasText = textBlocks.some((c) => c.type === 'text' && stripSessionContext(c.text).trim());

    const getToolResult = (tc: ToolCallContent): ToolResultContent | undefined =>
      tc.id ? toolResults.find((r) => getToolResultId(r) === tc.id) : undefined;
    const getToolOutput = (tc: ToolCallContent): ToolOutputContent | undefined =>
      tc.id ? toolOutputs.find((output) => getToolOutputId(output) === tc.id) : undefined;

    const isToolRunning = (tc: ToolCallContent): boolean =>
      !!entry.isStreaming && !getToolResult(tc);

    // [SILENT] responses — minimal indicator
    if (rawText === '[SILENT]') {
      return (
        <div className="awareness-entry silent-entry">
          <span className="silent-dot" />
          <span className="silent-label">silent</span>
        </div>
      );
    }

    // Skip entries that only have session_context and no other content
    if (!hasText && thinkingBlocks.length === 0 && toolCallBlocks.length === 0 && !entry.isStreaming) {
      return null;
    }

    const renderedBlocks: ReactNode[] = [];
    let pendingToolCalls: ToolCallContent[] = [];

    const flushToolCalls = (key: string) => {
      if (pendingToolCalls.length === 0) return;
      const calls = pendingToolCalls;
      pendingToolCalls = [];
      renderedBlocks.push(
        <ToolCallGroup key={key}>
          {calls.map((toolCall, index) => {
            const hasLaterRunningTool = calls.slice(index + 1).some((candidate) => isToolRunning(candidate));
            return (
              <ToolCallBlock
                key={toolCall.id || `${toolCall.name}-${key}-${index}`}
                block={toolCall}
                isRunning={isToolRunning(toolCall)}
                collapseAutoDetails={hasLaterRunningTool}
                output={getToolOutput(toolCall)}
                result={getToolResult(toolCall)}
                onExpandingContent={onExpandingContent}
              />
            );
          })}
        </ToolCallGroup>,
      );
    };

    entry.content.forEach((block, i) => {
      if (block.type === 'toolCall') {
        pendingToolCalls.push(block as ToolCallContent);
        return;
      }
      if (block.type === 'toolOutput' || block.type === 'toolResult') return;

      flushToolCalls(`tools-${i}`);

      if (block.type === 'thinking') {
        renderedBlocks.push(<ThinkingBlock key={i} text={block.thinking} />);
        return;
      }

      if (block.type === 'text') {
        const cleaned = stripSessionContext(block.text);
        if (!cleaned.trim()) return;
        const phaseClass = block.phase ? `phase-${block.phase.replace('_', '-')}` : '';
        renderedBlocks.push(
          <div key={i} className={`awareness-entry assistant-entry ${phaseClass} ${entry.isStreaming ? 'streaming' : ''}`}>
            {!entry.isStreaming && entry.timestamp && (
              <div className="awareness-meta">
                <span className="entry-timestamp">{formatTime(entry.timestamp)}</span>
              </div>
            )}
            <Markdown content={cleaned} imageVersion={entry.isStreaming ? undefined : entry.timestamp} />
          </div>,
        );
      }
    });
    flushToolCalls('tools-final');

    return (
      <>
        {renderedBlocks}
        {shouldRenderStreamingPlaceholder(entry) && (
          <div className="waiting-entry">
            <span className="waiting-spinner" role="status" aria-label="Waiting for agent response" />
          </div>
        )}
        {shouldRenderContinuationPlaceholder(entry) && (
          <div className="waiting-entry continuation">
            <span className="waiting-spinner" role="status" aria-label="Agent is writing" />
          </div>
        )}
      </>
    );
  }

  return null;
});

function ThinkingBlock({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  if (!text.trim()) return null;

  const preview = getThinkingPreview(text);
  const canExpand = preview.isTruncated;
  const displayText = expanded || !canExpand ? text.trimEnd() : preview.text;
  const toggle = () => {
    if (canExpand) setExpanded((current) => !current);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!canExpand) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggle();
    }
  };

  return (
    <div
      className={`awareness-entry awareness-thinking ${canExpand ? 'toggleable' : ''}`}
      onClick={canExpand ? toggle : undefined}
      onKeyDown={canExpand ? handleKeyDown : undefined}
      role={canExpand ? 'button' : undefined}
      tabIndex={canExpand ? 0 : undefined}
      aria-expanded={canExpand ? expanded : undefined}
    >
      <span className="thinking-icon" aria-hidden="true">{'\uD83D\uDCAD'}</span>
      <div className="thinking-text">
        <Markdown content={displayText} className="thinking-markdown" />
      </div>
      {canExpand && <span className="thinking-toggle">{expanded ? 'less' : 'more'}</span>}
    </div>
  );
}

function extractText(content: ContentBlock[]): string {
  return content
    .filter((c) => c.type === 'text')
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('');
}
