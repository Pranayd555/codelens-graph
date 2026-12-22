import * as path    from 'path';
import { GraphDB }  from '../graph/graphDB';
import { GraphNode, AgentContext, GraphEdge, Diagnosis } from '../types';
import { SnippetExtractor } from './snippetExtractor';
import { FileClassifier }   from './fileClassifier';
import { isConfigPath, isNodeModulePath } from '../utils';

// ─── Token estimator ──────────────────────────────────────────────────────────
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ─── Stop words ───────────────────────────────────────────────────────────────
const STOP_WORDS = new Set([
  'the','a','an','and','or','but','in','on','at','to','for','of','with',
  'by','from','is','are','was','were','be','been','being','have','has',
  'had','do','does','did','will','would','could','should','may','might',
  'must','shall','can','need','i','we','you','it','this','that','these',
  'those','my','your','our','its','me','us','him','her','them','please',
  'make','create','add','update','fix','change','write','build','implement',
  'function','class','file','code','new','using','use','want','get','set',
]);

function extractKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOP_WORDS.has(w));
}

// ─── ContextBuilder ───────────────────────────────────────────────────────────

export class ContextBuilder {
  private snippets    = new SnippetExtractor(() => this.db.getWorkspaceRoot());
  private classifier  = new FileClassifier(() => this.db.getWorkspaceRoot());

  constructor(private db: GraphDB) {}

  // ── Main build ────────────────────────────────────────────────────────────

  build(taskDescription: string, maxDepth = 2, maxTokenBudget = 2000, mode: 'short' | 'deep' = 'short', scope: 'workspace' | 'deps' | 'all' = 'workspace'): AgentContext {
    const keywords   = extractKeywords(taskDescription);

    let depVisibility: 'full' | 'metadata' | 'hidden' = 'hidden';
    if (scope === 'all' || scope === 'deps') {
      depVisibility = 'full';
    } else {
      depVisibility = 'hidden';
    }

    const entryNodes = this.findEntryPoints(keywords, scope);
    const entryIds   = entryNodes.map(n => n.id);

    const { nodes, edges } = this.db.bfsExpand(entryIds, maxDepth);
    const filteredNodes = nodes.filter(n => {
      const isNm = isNodeModulePath(n.filePath);
      const isCfg = isConfigPath(n.filePath);
      if (scope === 'workspace') {
        return !isNm && !isCfg;
      }
      if (scope === 'deps') {
        return isNm || isCfg;
      }
      return true;
    });

    const scored           = this.scoreNodes(filteredNodes, keywords, taskDescription);
    const ranked           = scored.map(s => s.node);
    const existingFiles    = this.db.getAllFiles(scope);
    const generatedAt      = Date.now();

    // The budget covers the rendered text, so candidates are measured by
    // rendering them. One token is kept for the estimate printed in the header.
    const measure = (ctx: AgentContext) => estimateTokens(this.buildSystemPromptInjection(ctx, mode));
    const fits    = (ctx: AgentContext) => measure(ctx) < maxTokenBudget;
    // Each symbol is looked up once, however many candidates include it.
    const diagnosed = new Map<string, Diagnosis[]>();
    const diagnose  = (node: GraphNode): Diagnosis[] => {
      let found = diagnosed.get(node.id);
      if (!found) { diagnosed.set(node.id, found = this.buildDiagnoses([node], taskDescription)); }
      return found;
    };
    const withTop = (count: number): AgentContext => {
      const top = ranked.slice(0, count);
      const ids = new Set(top.map(n => n.id));
      return {
        taskDescription,
        entryPoints: entryIds.slice(0, 10),
        subgraph: { nodes: top, edges: edges.filter(e => ids.has(e.fromId) && ids.has(e.toId)) },
        existingFiles,
        warnings: [],
        // ── IMPROVEMENT 1+2: diagnoses include import path + undefined refs ───
        diagnoses: top.flatMap(diagnose),
        tokenEstimate: 0,
        generatedAt,
        depVisibility,
        omitted: { fileMap: true, fileList: true },
      };
    };

    // Symbols come first: as many of the best ranked as fit, with the problems
    // found in them. Whatever is left goes to the warnings (which mostly repeat
    // what a symbol's own entry says) and then to the file overviews.
    let context = this.largestThatFits(ranked.length, withTop, fits);
    // ── IMPROVEMENT 3: rich warnings with exact location + snippet ────────────
    for (const warning of [
      ...this.symbolWarnings(context.subgraph.nodes, taskDescription),
      ...this.fileWarnings(keywords, scope),
    ]) {
      const next = { ...context, warnings: [...context.warnings, warning] };
      if (!fits(next)) { break; }
      context = next;
    }
    // ── IMPROVEMENT 4: category hints so agent finds files without grep ───────
    for (const part of ['fileMap', 'fileList'] as const) {
      const next = { ...context, omitted: { ...context.omitted, [part]: false } };
      if (fits(next)) { context = next; }
    }

    context.tokenEstimate = measure(context);
    return context;
  }

  // The context with the most symbols that still fits. Doubles the count until
  // it no longer fits, then bisects, so a huge neighbourhood is never rendered.
  private largestThatFits(
    total: number,
    withTop: (count: number) => AgentContext,
    fits: (ctx: AgentContext) => boolean,
  ): AgentContext {
    let best = withTop(0);
    let low  = 0;
    let high = total + 1; // the smallest count known not to fit
    for (let count = Math.min(8, total); count > low && count < high;) {
      const candidate = withTop(count);
      if (fits(candidate)) {
        best = candidate;
        low  = count;
      } else {
        high = count;
      }
      count = high > total ? Math.min(low * 2, total) : Math.floor((low + high) / 2);
    }
    return best;
  }

  // ── Entry point discovery ─────────────────────────────────────────────────

  private findEntryPoints(keywords: string[], scope: 'workspace' | 'deps' | 'all'): GraphNode[] {
    const found = new Map<string, GraphNode>();
    for (const kw of keywords) {
      for (const node of this.db.searchNodes(kw, 10, scope)) {
        if (!found.has(node.id)) { found.set(node.id, node); }
      }
    }
    return Array.from(found.values());
  }

  // ── Relevance scoring ─────────────────────────────────────────────────────

  private scoreNodes(
    nodes: GraphNode[],
    keywords: string[],
    task: string
  ): Array<{ node: GraphNode; score: number }> {
    return nodes.map(node => {
      let score  = 0;
      const nameL = node.name.toLowerCase();
      const taskL = task.toLowerCase();

      if (taskL.includes(nameL))          { score += 40; }
      for (const kw of keywords) {
        if (nameL.includes(kw))                           { score += 20; }
        if (node.signature?.toLowerCase().includes(kw))  { score += 10; }
        if (node.docComment?.toLowerCase().includes(kw)) { score += 5;  }
      }

      const typePriority: Record<string, number> = {
        function: 15, method: 15, class: 12, interface: 10,
        type: 8, variable: 5, property: 3, import: 1, file: 2,
      };
      score += typePriority[node.type] ?? 0;
      if (node.modifiers?.includes('export')) { score += 8; }

      return { node, score };
    }).sort((a, b) => b.score - a.score);
  }

  // ── IMPROVEMENT 3: Warnings with exact context ────────────────────────────
  // Now includes: exact file:line, the signature, and which callers use it.

  private symbolWarnings(nodes: GraphNode[], task: string): string[] {
    const warnings: string[] = [];
    const taskL    = task.toLowerCase();

    for (const node of nodes) {
      if (node.type === 'file' || node.type === 'import') { continue; }

      if (taskL.includes(node.name.toLowerCase())) {
        // Get callers from the graph for richer context
        const callerEdges = this.db.getEdgesTo(node.id, 'calls');
        const callerNames = callerEdges
          .map(e => this.db.getNode(e.fromId)?.name)
          .filter(Boolean)
          .slice(0, 3);

        const relPath  = node.filePath.replace(/\\/g, '/').split('/').slice(-3).join('/');
        let warning    = `"${node.name}" (${node.type}) already exists at .../${relPath}:${node.line}`;

        if (node.signature) {
          warning += `\n    Signature: ${node.signature.slice(0, 120)}`;
        }
        if (callerNames.length > 0) {
          warning += `\n    Called by: ${callerNames.join(', ')}`;
        }
        if (node.modifiers?.includes('export')) {
          warning += `\n    Already exported — import it, do not recreate`;
        }

        warnings.push(warning);
      }
    }

    return [...new Set(warnings)];
  }

  // Files whose name matches the task, with their category.
  private fileWarnings(keywords: string[], scope: 'workspace' | 'deps' | 'all'): string[] {
    const warnings: string[] = [];
    const allFiles = this.db.getAllFiles(scope);
    for (const fp of allFiles) {
      const basename = path.basename(fp).toLowerCase();
      for (const kw of keywords) {
        if (basename.includes(kw)) {
          const category = this.classifier.classify(fp);
          const relPath  = fp.replace(/\\/g, '/').split('/').slice(-3).join('/');
          warnings.push(`File already exists [${category}]: .../${relPath}`);
          break;
        }
      }
    }

    return [...new Set(warnings)];
  }

  // ── IMPROVEMENT 1+2: Diagnoses with snippets + import paths ──────────────
  // Builds concrete actionable items for the agent.

  private buildDiagnoses(nodes: GraphNode[], task: string): Diagnosis[] {
    const diagnoses: Diagnosis[] = [];

    for (const node of nodes) {
      // Undefined reference diagnosis — the genAI-style bugs
      if (node.undefinedRefs?.length) {
        for (const ref of node.undefinedRefs) {
          // Try to find where this ref IS defined in the codebase
          const definedIn = this.db.searchNodes(ref, 3)
            .filter(n => n.type !== 'import' && n.name === ref);

          const importStmt = definedIn.length > 0
            ? this.snippets.buildImportStatement(definedIn[0], node.filePath, node.language)
            : null;
          const suggestion = definedIn.length > 0
            ? `"${ref}" is defined in ${definedIn[0].filePath}:${definedIn[0].line}.` + (importStmt ? ` Add: ${importStmt}` : '')
            : `"${ref}" is not defined anywhere in the codebase — check spelling or add the definition`;

          diagnoses.push({
            severity:  'error',
            type:      'undefined_ref',
            message:   `"${node.name}" uses "${ref}" which is not imported or declared`,
            filePath:  node.filePath,
            line:      node.line,
            symbol:    ref,
            suggestion,
          });
        }
      }

      // Duplicate symbol warning — check if something with this name exists
      // in multiple files (common copy-paste problem)
      const taskL = task.toLowerCase();
      if (taskL.includes(node.name.toLowerCase()) && node.type !== 'file') {
        // A bounded but generous lookup: the canonical copy must be the same
        // for every warning, so all copies have to be visible at once.
        const duplicates = this.db.searchNodes(node.name, 50)
          .filter(n => n.name === node.name && n.id !== node.id && n.type === node.type);

        if (duplicates.length > 0) {
          const canonical = this.pickCanonicalCopy([node, ...duplicates]);
          const locations = duplicates
            .map(d => `${this.shortPath(d.filePath)}:${d.line}`)
            .join(', ');

          diagnoses.push({
            severity:   'warning',
            type:       'duplicate_symbol',
            message:    `"${node.name}" (${node.type}) exists in ${duplicates.length + 1} places: ${locations}`,
            filePath:   node.filePath,
            line:       node.line,
            symbol:     node.name,
            suggestion: `Use the existing one at ${this.shortPath(canonical.filePath)}:${canonical.line} — do not create another`,
          });
        }
      }
    }

    return diagnoses;
  }

  // Every copy of a duplicated symbol must point at the same file, otherwise
  // each one tells the agent to use itself. Prefer the exported copy (the one
  // callers can import), then the copy the graph already calls, then the
  // shallowest path, then alphabetical order.
  private pickCanonicalCopy(copies: GraphNode[]): GraphNode {
    const root = this.db.getWorkspaceRoot();
    const rel = (n: GraphNode) => this.relativePath(n.filePath, root);
    const ranked = copies.map(node => ({
      node,
      exported: node.modifiers?.includes('export') ? 0 : 1,
      callers:  this.db.getEdgesTo(node.id, 'calls').length,
    }));
    ranked.sort((a, b) =>
      a.exported - b.exported
      || b.callers - a.callers
      || rel(a.node).split('/').length - rel(b.node).split('/').length
      || rel(a.node).localeCompare(rel(b.node))
      || a.node.line - b.node.line
    );
    return ranked[0].node;
  }

  // Workspace-relative, forward slashes, last two segments: the same shape the
  // warnings use, and never an absolute Windows path.
  private shortPath(filePath: string): string {
    return this.relativePath(filePath, this.db.getWorkspaceRoot())
      .split('/')
      .filter(Boolean)
      .slice(-2)
      .join('/');
  }

  private relativePath(filePath: string, root: string | null): string {
    const rel = root ? path.relative(root, filePath) : filePath;
    return rel.replace(/\\/g, '/');
  }

  // ── IMPROVEMENT 1: System prompt injection with snippets + relations ──────

  buildSystemPromptInjection(context: AgentContext, mode: 'short' | 'deep' = 'short'): string {
    const lines: string[] = [
      '## Codebase Context (CodeLens Graph)',
      `Generated: ${new Date(context.generatedAt).toISOString()}`,
      `Token estimate: ~${context.tokenEstimate}`,
      '',
    ];

    // ── IMPROVEMENT 4: Category-based file map at the top ─────────────────
    const keywords     = extractKeywords(context.taskDescription);
    const categoryHint = context.omitted?.fileMap ? '' : this.classifier.buildCategoryHint(context.existingFiles, keywords);
    if (categoryHint) {
      lines.push('### File map (by category):');
      lines.push(categoryHint);
      lines.push('');
    }

    if (context.depVisibility === 'metadata') {
      const depsNodes = this.db.getNodesByType('file').filter(n => isNodeModulePath(n.filePath) || isConfigPath(n.filePath));
      if (depsNodes.length > 0) {
        lines.push('### Dependencies & Configurations (metadata-only):');
        for (const n of depsNodes) {
          const relPath = n.filePath.replace(/\\/g, '/').split('/node_modules/').pop() || n.filePath;
          if (isNodeModulePath(n.filePath)) {
            if (n.filePath.endsWith('package.json') && n.signature) {
              lines.push(`- node_modules/${relPath.replace('/package.json', '')} (${n.signature})`);
            } else if (n.filePath.endsWith('index.d.ts') || n.filePath.endsWith('.d.ts')) {
              lines.push(`- node_modules/${relPath} (type definitions)`);
            }
          } else {
            lines.push(`- ${n.name} (config)`);
          }
        }
        lines.push('');
      }
    }

    // ── IMPROVEMENT 1: Symbols with snippet + IMPROVEMENT 2: import path ──
    lines.push('### Relevant symbols:');
    lines.push('');

    for (const node of context.subgraph.nodes) {
      if (node.type === 'import' || node.type === 'file') { continue; }

      const relPath = node.filePath.replace(/\\/g, '/').split('/').slice(-3).join('/');

      // Header line: type, name, location
      lines.push(`#### [${node.type}] \`${node.name}\``);
      lines.push(`- **Location:** \`.../${relPath}:${node.line}\``);

      // IMPROVEMENT 2: Import path — tell agent exactly how to import this
      const importStmt = this.snippets.buildWorkspaceImportStatement(node);
      if (importStmt) { lines.push(`- **Import as:** \`${importStmt}\` (path from workspace root)`); }

      // Signature
      if (node.signature) {
        lines.push(`- **Signature:** \`${node.signature.slice(0, 150)}\``);
      }

      // Return type + params
      if (node.returnType) { lines.push(`- **Returns:** \`${node.returnType}\``); }
      if (node.params?.length) {
        lines.push(`- **Params:** ${node.params.map(p => `\`${p.name}: ${p.type ?? '?'}\``).join(', ')}`);
      }

      // IMPROVEMENT 1: Callers and callees in one shot ("used by / depends on")
      const callerEdges = context.subgraph.edges.filter(e => e.toId === node.id   && e.type === 'calls');
      const calleeEdges = context.subgraph.edges.filter(e => e.fromId === node.id && e.type === 'calls');

      if (callerEdges.length > 0) {
        const callers = callerEdges
          .map(e => context.subgraph.nodes.find(n => n.id === e.fromId)?.name)
          .filter(Boolean).join(', ');
        lines.push(`- **Used by:** ${callers}`);
      }
      if (calleeEdges.length > 0) {
        const callees = calleeEdges
          .map(e => context.subgraph.nodes.find(n => n.id === e.toId)?.name)
          .filter(Boolean).join(', ');
        lines.push(`- **Calls:** ${callees}`);
      }

      // Undefined refs warning inline on the symbol
      if (node.undefinedRefs?.length) {
        lines.push(`- **⚠️ Undefined refs:** \`${node.undefinedRefs.join('`, `')}\``);
      }

      // IMPROVEMENT 1: Actual code snippet — eliminates the file read
      if (mode === 'deep') {
        const snippet = this.snippets.extractSnippet(node);
        if (snippet) {
          lines.push('- **Snippet:**');
          lines.push('```' + node.language);
          lines.push(snippet);
          lines.push('```');
        }
      }

      lines.push('');
    }

    // ── IMPROVEMENT 3: Warnings with full context ─────────────────────────
    if (context.warnings.length > 0) {
      lines.push('### ⚠️ Existing symbols — do not recreate:');
      lines.push('');
      for (const w of context.warnings) { lines.push(`- ${w}`); }
      lines.push('');
    }

    // ── Diagnoses (errors the graph already found) ────────────────────────
    const errors   = context.diagnoses.filter(d => d.severity === 'error');
    const warnings = context.diagnoses.filter(d => d.severity === 'warning');

    if (errors.length > 0) {
      lines.push('### 🔴 Errors to fix:');
      for (const d of errors) {
        lines.push(`- **${d.message}**`);
        if (d.suggestion) { lines.push(`  → Fix: ${d.suggestion}`); }
      }
      lines.push('');
    }

    if (warnings.length > 0) {
      lines.push('### 🟡 Warnings:');
      for (const d of warnings) {
        lines.push(`- ${d.message}`);
        if (d.suggestion) { lines.push(`  → ${d.suggestion}`); }
      }
      lines.push('');
    }

    // ── All files (compact, categorised) ─────────────────────────────────
    if (context.omitted?.fileList) { return lines.join('\n'); }
    lines.push('### All workspace files:');
    const groups = this.classifier.groupFiles(context.existingFiles);
    for (const [label, files] of groups) {
      const maxShow = 15;
      const shown = files.slice(0, maxShow).map(f => path.basename(f)).join(', ');
      const extra = files.length > maxShow ? ` (+ ${files.length - maxShow} more)` : '';
      lines.push(`**${label}:** ${shown}${extra}`);
    }

    return lines.join('\n');
  }

  // Keep for backward compat (used by extension.ts showContext command)
  serialize(context: AgentContext, mode: 'short' | 'deep' = 'short'): string {
    return this.buildSystemPromptInjection(context, mode);
  }
}
