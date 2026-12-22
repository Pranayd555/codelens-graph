import * as fs   from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { GraphNode, GraphEdge, ParsedFile, Param, NodeType, CallReference } from '../types';
import { isConfigPath, isNodeModulePath } from '../utils';

// Bump whenever parsing changes what is stored for unchanged files (new node or
// edge kinds, scope rules, ...). Indexes built with another version re-parse
// every file once on the next scan, so existing users get the fix without a
// manual rebuild. 2: CommonJS require() imports (#9). 3: arrow-function symbols,
// JS default/rest/destructured params, no JSX intrinsics in undefinedRefs.
// 4: non-ASCII parameter names (#43); the regex fallback no longer indexes
// indented call statements as methods (#44).
// 5: Go import names, imported packages in scope, and type/var/const
// declarations, including grouped blocks (#38); declarations named like
// keywords or test hooks are kept (#40); Python typed/splat params, module and
// class variables, attribute calls, builtins, first-assignment locals, `#`
// comments and `//` floor division (#37).
export const PARSER_VERSION = '5';

// ─── Language → WASM mapping ──────────────────────────────────────────────────

const EXTENSION_MAP: Record<string, { language: string; wasm: string }> = {
  '.ts':   { language: 'typescript', wasm: 'tree-sitter-typescript.wasm' },
  '.tsx':  { language: 'tsx',        wasm: 'tree-sitter-tsx.wasm'        },
  '.js':   { language: 'javascript', wasm: 'tree-sitter-javascript.wasm' },
  '.jsx':  { language: 'javascript', wasm: 'tree-sitter-javascript.wasm' },
  '.mjs':  { language: 'javascript', wasm: 'tree-sitter-javascript.wasm' },
  '.cjs':  { language: 'javascript', wasm: 'tree-sitter-javascript.wasm' },
  '.py':   { language: 'python',     wasm: 'tree-sitter-python.wasm'     },
  '.go':   { language: 'go',         wasm: 'tree-sitter-go.wasm'         },
  '.rs':   { language: 'rust',       wasm: 'tree-sitter-rust.wasm'       },
  '.java': { language: 'java',       wasm: 'tree-sitter-java.wasm'       },
  '.cs':   { language: 'c_sharp',    wasm: 'tree-sitter-c_sharp.wasm'    },
  '.cpp':  { language: 'cpp',        wasm: 'tree-sitter-cpp.wasm'        },
  '.cc':   { language: 'cpp',        wasm: 'tree-sitter-cpp.wasm'        },
  '.c':    { language: 'c',          wasm: 'tree-sitter-c.wasm'          },
  '.h':    { language: 'c',          wasm: 'tree-sitter-c.wasm'          },
  '.rb':   { language: 'ruby',       wasm: 'tree-sitter-ruby.wasm'       },
  '.php':  { language: 'php',        wasm: 'tree-sitter-php.wasm'        },
  '.swift':{ language: 'swift',      wasm: 'tree-sitter-swift.wasm'      },
  '.kt':   { language: 'kotlin',     wasm: 'tree-sitter-kotlin.wasm'     },
};

const KEYWORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'export', 'extends', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof',
  'new', 'return', 'super', 'switch', 'this', 'throw', 'try', 'typeof', 'var', 'void', 'while',
  'with', 'yield', 'let', 'static', 'enum', 'await', 'implements', 'package', 'protected',
  'interface', 'private', 'public', 'def', 'elif', 'except', 'func', 'fn', 'struct', 'impl', 'mut',
  'pub', 'use', 'type', 'and', 'or', 'not'
]);

const TEST_HOOKS = new Set([
  'describe', 'it', 'test', 'beforeeach', 'aftereach', 'beforeall', 'afterall', 'before', 'after', 'setup', 'teardown', 'suite', 'expect'
]);

const FUNCTION_AST_TYPES = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
  'function_definition',
  'async_function_def',
  'method_declaration',
  'function_item',
  'constructor_declaration',
]);

function isInsideFunctionOrMethod(node: any): boolean {
  let curr = node.parent;
  while (curr) {
    if (FUNCTION_AST_TYPES.has(curr.type)) {
      return true;
    }
    curr = curr.parent;
  }
  return false;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function makeNodeId(filePath: string, name: string, line: number): string {
  return `${filePath}::${name}::${line}`;
}
export function makeEdgeId(from: string, type: string, to: string): string {
  return `${from}--${type}-->${to}`;
}
function contentHash(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

// ─── Tree-sitter node type queries per language ───────────────────────────────
// Maps language → which AST node types map to which GraphNode types,
// and which child fields contain the name, params, return type.

interface LangQuery {
  nodeTypes:    Record<string, NodeType>;   // treeSitterType → our NodeType
  nameField:    string;                     // field that holds the identifier
  paramsField?: string;
  returnField?: string;
  bodyField?:   string;
  importTypes:  string[];                   // AST node types that are imports
  callTypes:    string[];                   // AST node types that are function calls
  callNamePath: string[];                   // how to get the name from a call node
}

const LANG_QUERIES: Record<string, LangQuery> = {
  typescript: {
    nodeTypes: {
      function_declaration:           'function',
      function_expression:            'function',
      arrow_function:                 'function',
      method_definition:              'method',
      class_declaration:              'class',
      abstract_class_declaration:     'class',
      interface_declaration:          'interface',
      type_alias_declaration:         'type',
      enum_declaration:               'enum',
      lexical_declaration:            'variable',
      variable_declaration:           'variable',
    },
    nameField:    'name',
    paramsField:  'parameters',
    returnField:  'return_type',
    bodyField:    'body',
    importTypes:  ['import_statement', 'import_require_clause'],
    callTypes:    ['call_expression'],
    callNamePath: ['function'],
  },
  javascript: {
    nodeTypes: {
      function_declaration:  'function',
      function_expression:   'function',
      arrow_function:        'function',
      method_definition:     'method',
      class_declaration:     'class',
      lexical_declaration:   'variable',
      variable_declaration:  'variable',
    },
    nameField:    'name',
    paramsField:  'parameters',
    bodyField:    'body',
    importTypes:  ['import_statement'],
    callTypes:    ['call_expression'],
    callNamePath: ['function'],
  },
  python: {
    nodeTypes: {
      function_definition:   'function',
      async_function_def:    'function',
      class_definition:      'class',
      assignment:            'variable',
      augmented_assignment:  'variable',
    },
    nameField:    'name',
    paramsField:  'parameters',
    returnField:  'return_type',
    bodyField:    'body',
    importTypes:  ['import_statement', 'import_from_statement'],
    callTypes:    ['call'],
    callNamePath: ['function'],
  },
  go: {
    nodeTypes: {
      function_declaration:  'function',
      method_declaration:    'method',
      type_declaration:      'class',
      var_declaration:       'variable',
      const_declaration:     'variable',
    },
    nameField:    'name',
    paramsField:  'parameters',
    returnField:  'result',
    bodyField:    'body',
    importTypes:  ['import_declaration'],
    callTypes:    ['call_expression'],
    callNamePath: ['function'],
  },
  rust: {
    nodeTypes: {
      function_item:  'function',
      impl_item:      'class',
      struct_item:    'class',
      trait_item:     'interface',
      enum_item:      'enum',
      let_declaration:'variable',
    },
    nameField:    'name',
    paramsField:  'parameters',
    returnField:  'return_type',
    bodyField:    'body',
    importTypes:  ['use_declaration'],
    callTypes:    ['call_expression'],
    callNamePath: ['function'],
  },
  java: {
    nodeTypes: {
      method_declaration:        'method',
      class_declaration:         'class',
      interface_declaration:     'interface',
      enum_declaration:          'enum',
      field_declaration:         'variable',
      constructor_declaration:   'method',
    },
    nameField:    'name',
    paramsField:  'formal_parameters',
    returnField:  'type',
    bodyField:    'body',
    importTypes:  ['import_declaration'],
    callTypes:    ['method_invocation'],
    callNamePath: ['name'],
  },
};

// tsx shares with typescript
LANG_QUERIES['tsx'] = LANG_QUERIES['typescript'];
// c_sharp, cpp, c, ruby, php, swift, kotlin — fallback to regex for now
// (they'll use the RegexFallback parser below)

// ─── TreeSitterParser ─────────────────────────────────────────────────────────

// web-tree-sitter replaces its module exports during init, so it can only be
// initialised once per process. Every parser shares that one initialisation; a
// second init would fail and silently leave its parser on the regex fallback.
let treeSitterRuntime: Promise<any> | null = null;

export class TreeSitterParser {
  // Lazily initialised — we only load WASM when we first need it
  private Parser: typeof import('web-tree-sitter') | null = null;
  private languages   = new Map<string, import('web-tree-sitter')>();
  private wasmDir: string;
  private initialised = false;

  constructor(wasmDir?: string) {
    if (wasmDir) {
      this.wasmDir = wasmDir;
    } else {
      // When bundled with esbuild: __dirname = dist/, WASM files are in dist/wasm/
      // When running from tsc: __dirname = out/ingestion/, fall back to node_modules
      const distWasm = path.join(__dirname, 'wasm');
      const nodeModulesWasm = path.join(__dirname, '..', '..', 'node_modules', 'tree-sitter-wasms', 'out');
      this.wasmDir = require('fs').existsSync(distWasm) ? distWasm : nodeModulesWasm;
    }
  }

  async init(): Promise<void> {
    if (this.initialised) { return; }
    try {
      treeSitterRuntime ??= this.loadRuntime();
      this.Parser = await treeSitterRuntime;
      this.initialised = true;
    } catch (e) {
      treeSitterRuntime = null;
      console.warn('[CodeLens] tree-sitter init failed, falling back to regex:', e);
    }
  }

  private async loadRuntime(): Promise<any> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Parser = require('web-tree-sitter');
    // Resolve tree-sitter.wasm — in dist/wasm/ when bundled, otherwise node_modules
    const treeSitterWasm = require('path').join(this.wasmDir, 'tree-sitter.wasm');
    let wasmPath = treeSitterWasm;
    if (!require('fs').existsSync(wasmPath)) {
      try {
        wasmPath = require('path').join(
          require('path').dirname(require.resolve('web-tree-sitter')), 'tree-sitter.wasm'
        );
      } catch (resolveErr) {
        console.warn('[CodeLens] Failed to resolve fallback tree-sitter path:', resolveErr);
      }
    }
    await Parser.init({ locateFile: () => wasmPath });
    return Parser;
  }

  isReady(): boolean { return this.initialised && this.Parser !== null; }

  private async getLanguage(langName: string): Promise<import('web-tree-sitter') | null> {
    if (!this.Parser) { return null; }
    if (this.languages.has(langName)) { return this.languages.get(langName)!; }

    // Map our language names to WASM filenames
    const wasmName = `tree-sitter-${langName}.wasm`;
    const wasmPath = path.join(this.wasmDir, wasmName);

    if (!fs.existsSync(wasmPath)) {
      console.warn(`[CodeLens] WASM not found: ${wasmPath}`);
      return null;
    }

    try {
      const lang = await (this.Parser as any).Language.load(wasmPath);
      this.languages.set(langName, lang);
      return lang;
    } catch (e) {
      console.warn(`[CodeLens] Failed to load language ${langName}:`, e);
      return null;
    }
  }

  // ── Main parse ────────────────────────────────────────────────────────────

  async parseFile(filePath: string, content: string, language: string): Promise<ParsedFile> {
    if (!this.Parser) {
      return { filePath, language, nodes: [], edges: [], callRefs: [], parseErrors: ['tree-sitter not initialised'] };
    }

    const lang = await this.getLanguage(language);
    if (!lang) {
      return { filePath, language, nodes: [], edges: [], callRefs: [], parseErrors: [`No grammar for ${language}`] };
    }

    const parser = new (this.Parser as any)();
    parser.setLanguage(lang);
    this.declarationCache.clear(); // node ids are only unique within one tree

    let tree: any;
    try {
      tree = parser.parse(content);
    } catch (e) {
      return { filePath, language, nodes: [], edges: [], callRefs: [], parseErrors: [`Parse failed: ${e}`] };
    }

    const query = LANG_QUERIES[language];
    if (!query) {
      return { filePath, language, nodes: [], edges: [], callRefs: [], parseErrors: [`No query config for ${language}`] };
    }

    const lines   = content.split('\n');
    const now     = Date.now();
    const nodes:  GraphNode[] = [];
    const edges:  GraphEdge[] = [];
    const callRefs: CallReference[] = [];

    // File node
    const fileNode: GraphNode = {
      id:           makeNodeId(filePath, '__file__', 0),
      type:         'file',
      name:         path.basename(filePath),
      filePath,
      line:         0,
      endLine:      lines.length,
      language,
      size:         Buffer.byteLength(content),
      lastModified: fs.statSync(filePath).mtimeMs,
      hash:         contentHash(content),
      updatedAt:    now,
    };
    nodes.push(fileNode);

    // ── Collect file-level imports for scope analysis ─────────────────────
    const fileImportedNames: string[] = [];
    const fileModuleLevelVars: string[] = [];

    this.walkTree(tree.rootNode, (node: any) => {
      if (query.importTypes.includes(node.type)) {
        const names = this.extractImportNames(node, language);
        fileImportedNames.push(...names);
        const line = node.startPosition.row + 1;
        const importId = makeNodeId(filePath, `__import__${names.join(',')}`, line);
        
        // Skip creating import GraphNodes for node_modules files
        if (isNodeModulePath(filePath)) {
          return;
        }

        nodes.push({
          id: importId, type: 'import',
          name: this.getImportSource(node, content) ?? names.join(','),
          filePath, line, endLine: node.endPosition.row + 1,
          language, signature: content.slice(node.startIndex, node.endIndex).slice(0, 120),
          updatedAt: now,
        });
        edges.push({
          id: makeEdgeId(fileNode.id, 'imports', importId),
          fromId: fileNode.id, toId: importId, type: 'imports',
        });
      } else if (
        (language === 'javascript' || language === 'typescript' || language === 'tsx') &&
        (node.type === 'lexical_declaration' || node.type === 'variable_declaration')
      ) {
        const cjsRequires = this.extractCommonJsRequires(node, content);
        for (const req of cjsRequires) {
          if (node.parent?.type === 'program') {
            fileImportedNames.push(...req.names);
          }
          if (isNodeModulePath(filePath)) {
            continue;
          }
          const importId = makeNodeId(filePath, `__import__${req.names.join(',')}`, req.line);
          nodes.push({
            id: importId,
            type: 'import',
            name: req.source,
            filePath,
            line: req.line,
            endLine: req.endLine,
            language,
            signature: req.signature,
            updatedAt: now,
          });
          edges.push({
            id: makeEdgeId(fileNode.id, 'imports', importId),
            fromId: fileNode.id,
            toId: importId,
            type: 'imports',
          });
        }
      }
    });

    // ── Pre-collect all declared names in this file for scope analysis ─────
    const fileDefinedSymbols: string[] = [];
    this.walkTree(tree.rootNode, (tsNode: any) => {
      const ourType = query.nodeTypes[tsNode.type];
      if (!ourType) { return; }
      if (ourType === 'variable' && (this.isCommonJsRequire(tsNode) || this.declaresBoundFunction(tsNode))) { return; }
      const name = this.getNodeName(tsNode, query.nameField, content);
      if (!name || name === '__file__') { return; }
      // No KEYWORDS/TEST_HOOKS filter on declarations: a reserved word can't be
      // a declaration name, and test hooks are calls, not declarations, so this
      // walk never sees `it('...', () => {})`. Filtering by name dropped real
      // symbols like `delete()`, `setup()` and Rust `fn new` (#40).
      if (ourType === 'variable' && isInsideFunctionOrMethod(tsNode)) { return; }
      fileDefinedSymbols.push(name);
    });

    // ── Walk all declaration nodes ─────────────────────────────────────────
    const functionNodes = new Map<number, GraphNode>();
    this.walkTree(tree.rootNode, (tsNode: any) => {
      const ourType = query.nodeTypes[tsNode.type];
      if (!ourType) { return; }
      if (ourType === 'variable' && (this.isCommonJsRequire(tsNode) || this.declaresBoundFunction(tsNode))) { return; }
      if (ourType === 'variable' && isInsideFunctionOrMethod(tsNode)) { return; }
      if (isNodeModulePath(filePath) && ['function', 'method', 'variable', 'import'].includes(ourType)) { return; }

      // `const f = () => {}` is located and described by its whole declaration.
      const bound = this.boundFunction(tsNode);

      for (const entry of this.declarationEntries(tsNode, query.nameField, content)) {
        const name = entry.name;
        if (name === '__file__') { continue; }

        const declNode = bound?.declaration ?? entry.node;
        const nodeType = bound?.isClassField ? 'method' : ourType;
        const line     = declNode.startPosition.row + 1;
        const endLine  = declNode.endPosition.row + 1;

        // Get params
        let params = query.paramsField
          ? this.extractParams(tsNode.childForFieldName?.(query.paramsField), content)
          : undefined;
        // `x => x + 1` has a single `parameter` instead of a parameter list.
        if (!params && tsNode.type === 'arrow_function') {
          const single = tsNode.childForFieldName?.('parameter');
          if (single?.type === 'identifier') { params = [{ name: single.text.trim(), rest: false }]; }
        }

        // Get return type
        const returnType = query.returnField
          ? tsNode.childForFieldName?.(query.returnField)?.text?.trim()
          : undefined;

        // Get modifiers (export, async, public, etc.)
        const modifiers = bound
          ? [...new Set([...this.extractModifiers(declNode, content), ...this.extractModifiers(tsNode, content)])]
          : this.extractModifiers(tsNode, content);

        // Get docstring from preceding comment
        const docComment = this.extractDocComment(declNode, lines);

        // Scope analysis on function/method bodies
        let undefinedRefs: string[] | undefined;
        let localVars:     string[] | undefined;
        let instantiates:  string[] | undefined;

        if (ourType === 'function' || ourType === 'method') {
          const bodyNode = (query.bodyField ? tsNode.childForFieldName?.(query.bodyField) : null) ?? tsNode;
          const body = query.bodyField
            ? tsNode.childForFieldName?.(query.bodyField)?.text ?? ''
            : content.slice(tsNode.startIndex, tsNode.endIndex);

          const parentVars = this.collectParentScopes(tsNode, language, content);

          const scope = this.analyseScope(body, params ?? [], fileImportedNames, fileModuleLevelVars, language, fileDefinedSymbols, bodyNode, parentVars);
          if (scope.undefinedRefs.length)  undefinedRefs = scope.undefinedRefs;
          if (scope.localVars.length)      localVars     = scope.localVars;
          if (scope.instantiates.length)   instantiates  = scope.instantiates;
        }

        // Track module-level vars for scope analysis
        if (ourType === 'variable' && tsNode.startPosition.column === 0) {
          fileModuleLevelVars.push(name);
        }

        const nodeId = makeNodeId(filePath, name, line);
        const graphNode: GraphNode = {
          id: nodeId, type: nodeType, name, filePath,
          line, endLine, language,
          signature:   content.slice(declNode.startIndex, declNode.startIndex + 200).split('\n')[0].trim(),
          returnType,
          params,
          modifiers,
          docComment,
          undefinedRefs,
          localVars,
          instantiates,
          hash:      contentHash(content.slice(entry.node.startIndex, entry.node.endIndex)),
          updatedAt: now,
        };

        nodes.push(graphNode);
        if (nodeType === 'function' || nodeType === 'method') { functionNodes.set(tsNode.id, graphNode); }
        edges.push({
          id: makeEdgeId(fileNode.id, 'contains', nodeId),
          fromId: fileNode.id, toId: nodeId, type: 'contains',
        });

        // Emit undefined_ref edges
        if (undefinedRefs) {
          for (const ref of undefinedRefs) {
            edges.push({
              id: makeEdgeId(nodeId, 'undefined_ref', `${filePath}::${ref}::0`),
              fromId: nodeId,
              toId:   `${filePath}::${ref}::0`,
              type:   'undefined_ref',
              metadata: { symbolName: ref },
            });
          }
        }

        // Emit instantiates edges
        if (instantiates) {
          for (const cls of instantiates) {
            edges.push({
              id: makeEdgeId(nodeId, 'instantiates', `__class__::${cls}`),
              fromId: nodeId, toId: `__class__::${cls}`,
              type: 'instantiates', metadata: { className: cls },
            });
          }
        }
      }
    });

    // Retain every call as a durable reference. The workspace-level resolver
    // links these to definitions after all files have been indexed.
    this.walkTree(tree.rootNode, (tsNode: any) => {
      if (!query.callTypes.includes(tsNode.type)) { return; }

      const calleeName = this.getCallName(tsNode, query.callNamePath, content);
      if (!calleeName) { return; }

      const enclosing = this.findEnclosingFunction(tsNode, functionNodes);
      if (!enclosing) { return; }

      const callTarget = tsNode.childForFieldName?.(query.callNamePath[0]);
      const qualifier = callTarget?.type === 'member_expression' || callTarget?.type === 'attribute'
        ? callTarget.childForFieldName?.('object')?.text?.trim()
        : undefined;
      const line = tsNode.startPosition.row + 1;
      const column = tsNode.startPosition.column;

      callRefs.push({
        id: `${enclosing.id}::call::${calleeName}::${line}:${column}`,
        fromId: enclosing.id,
        filePath,
        symbolName: calleeName,
        qualifier,
        line,
      });
    });

    return { filePath, language, nodes, edges, callRefs, parseErrors: [] };
  }

  // ── Tree walking ──────────────────────────────────────────────────────────

  private walkTree(node: any, visit: (n: any) => void): void {
    visit(node);
    for (let i = 0; i < node.childCount; i++) {
      this.walkTree(node.child(i), visit);
    }
  }

  // ── Name extraction ───────────────────────────────────────────────────────

  // An anonymous function that takes its name from what it is bound to: a
  // non-nested `const f = () => {}` or a class field `f = () => {}`. Functions
  // nested in other functions stay part of their parent, like local variables.
  private boundFunction(node: any): { name: string; declaration: any; isClassField: boolean } | null {
    if (node.type !== 'arrow_function' && node.type !== 'function_expression') { return null; }
    if (node.childForFieldName?.('name') || isInsideFunctionOrMethod(node)) { return null; }
    const parent = node.parent;
    if (parent?.childForFieldName?.('value')?.id !== node.id) { return null; }
    if (parent.type === 'variable_declarator') {
      const id = parent.childForFieldName('name');
      return id?.type === 'identifier'
        ? { name: id.text.trim(), declaration: parent.parent ?? parent, isClassField: false }
        : null;
    }
    if (parent.type === 'public_field_definition' || parent.type === 'field_definition') {
      const key = parent.childForFieldName('name') ?? parent.childForFieldName('property');
      return key?.type === 'property_identifier' || key?.type === 'private_property_identifier'
        ? { name: key.text.trim(), declaration: parent, isClassField: true }
        : null;
    }
    return null;
  }

  // Whether the variable node a declaration would produce is really a function.
  private declaresBoundFunction(node: any): boolean {
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child.type === 'variable_declarator') {
        const value = child.childForFieldName?.('value');
        return !!value && this.boundFunction(value) !== null;
      }
    }
    return false;
  }

  private getNodeName(node: any, field: string, _content: string): string | null {
    const bound = this.boundFunction(node);
    if (bound) { return bound.name; }

    // Python `assignment`/`augmented_assignment` have no name field; the bound
    // name is the `left` field. Attributes (`self.repo = ...`) and tuple
    // patterns have no single name and are skipped.
    if (node.type === 'assignment' || node.type === 'augmented_assignment') {
      const left = node.childForFieldName?.('left');
      return left?.type === 'identifier' ? left.text.trim() : null;
    }

    // Try field name first
    const named = node.childForFieldName?.(field);
    if (named) { return named.text.trim(); }

    // For variable declarations: look for first identifier
    if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child.type === 'variable_declarator') {
          const id = child.childForFieldName?.('name');
          if (id) {
            if (id.type === 'identifier') {
              return id.text.trim();
            }
            return null;
          }
        }
      }
    }

    return null;
  }

  // A declaration node and the names it binds. Go nests the declared names in
  // specs (`var (…)`, `const (…)`, `type (…)`), and one spec can name several
  // identifiers (`var a, b int`); every other language maps one node to one
  // name. The spec is kept so line numbers and signatures stay on the actual
  // declaration rather than on the block.
  private declarationEntries(node: any, field: string, content: string): { name: string; node: any }[] {
    if (node.type === 'var_declaration' || node.type === 'const_declaration' || node.type === 'type_declaration') {
      const entries: { name: string; node: any }[] = [];
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child.type === 'var_spec' || child.type === 'const_spec'
            || child.type === 'type_spec' || child.type === 'type_alias') {
          for (const name of this.specNames(child)) { entries.push({ name, node: child }); }
        }
      }
      return entries;
    }

    const name = this.getNodeName(node, field, content);
    return name ? [{ name, node }] : [];
  }

  // Names bound by a single Go spec: the identifiers before its type or value.
  private specNames(spec: any): string[] {
    if (spec.type === 'type_spec' || spec.type === 'type_alias') {
      const name = spec.childForFieldName?.('name')?.text?.trim();
      return name ? [name] : [];
    }
    const names: string[] = [];
    for (const child of spec.namedChildren ?? []) {
      if (child.type !== 'identifier') { break; }
      names.push(child.text.trim());
    }
    return names;
  }

  private getCallName(node: any, pathFields: string[], _content: string): string | null {
    let current = node;
    for (const field of pathFields) {
      current = current.childForFieldName?.(field);
      if (!current) { return null; }
    }
    // Handle member expressions: obj.method → extract "method"
    if (current.type === 'member_expression') {
      return current.childForFieldName?.('property')?.text?.trim() ?? null;
    }
    // Python's equivalent: self.repo.get → "get"; the receiver is the qualifier.
    if (current.type === 'attribute') {
      return current.childForFieldName?.('attribute')?.text?.trim() ?? null;
    }
    if (current.type === 'identifier') { return current.text.trim(); }
    return null;
  }

  // The innermost symbol whose function contains this node. Walks the syntax
  // tree, because line numbers can't separate functions sharing their lines.
  private findEnclosingFunction(node: any, functionNodes: Map<number, GraphNode>): GraphNode | null {
    for (let curr = node.parent; curr; curr = curr.parent) {
      const found = functionNodes.get(curr.id);
      if (found) { return found; }
    }
    return null;
  }

  // ── Import name extraction ────────────────────────────────────────────────

  private extractImportNames(node: any, language: string): string[] {
    const names: string[] = [];
    if (language === 'typescript' || language === 'javascript' || language === 'tsx') {
      // import { A, B } from 'x'  or  import X from 'x'
      this.walkTree(node, (n: any) => {
        if (n.type === 'identifier' || n.type === 'import_specifier') {
          const text = n.text.trim();
          if (text && /^\w+$/.test(text)) { names.push(text); }
        }
      });
    } else if (language === 'python') {
      this.walkTree(node, (n: any) => {
        if (n.type === 'dotted_name' || n.type === 'aliased_import') {
          names.push(n.text.split(' as ').pop()?.trim() ?? n.text.trim());
        }
      });
    } else if (language === 'go') {
      // `import str "strings"` binds `str`; a plain spec binds the last path
      // segment. Dot and blank imports bind no name to qualify.
      this.walkTree(node, (n: any) => {
        if (n.type !== 'import_spec') { return; }
        const alias = n.childForFieldName?.('name')?.text?.trim();
        const pkg = n.childForFieldName?.('path')?.text?.replace(/["`]/g, '').trim();
        if (alias && alias !== '_' && alias !== '.') { names.push(alias); }
        else if (!alias && pkg) { names.push(pkg.split('/').pop() ?? pkg); }
      });
    }
    return [...new Set(names)].filter(n => n.length > 1);
  }

  private getImportSource(node: any, _content: string): string | null {
    // Go keeps each path in an import_spec, one per declaration or inside a
    // grouped `import (…)` block; they are joined so one node names them all.
    if (node.type === 'import_declaration') {
      const paths: string[] = [];
      this.walkTree(node, (n: any) => {
        if (n.type !== 'import_spec') { return; }
        const p = n.childForFieldName?.('path')?.text?.replace(/["`]/g, '').trim();
        if (p) { paths.push(p); }
      });
      if (paths.length) { return paths.join(', '); }
    }

    // Look for string literal child (the module path)
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child.type === 'string' || child.type === 'string_literal') {
        return child.text.replace(/['"]/g, '').trim();
      }
    }

    const text = node.text?.trim?.() ?? '';
    const pythonFrom = /^from\s+([.\w]+)\s+import\b/.exec(text);
    if (pythonFrom) { return pythonFrom[1]; }
    const pythonImport = /^import\s+([.\w]+)/.exec(text);
    if (pythonImport) { return pythonImport[1]; }
    return null;
  }

  // ── CommonJS require extraction ───────────────────────────────────────────

  private getRequireCall(valNode: any): any | null {
    if (!valNode) { return null; }
    let curr = valNode;
    while (curr) {
      if (
        curr.type === 'as_expression' ||
        curr.type === 'type_assertion' ||
        curr.type === 'parenthesized_expression' ||
        curr.type === 'non_null_expression'
      ) {
        curr = curr.childForFieldName?.('expression') ?? curr.namedChildren?.[0] ?? null;
      } else {
        break;
      }
    }
    if (!curr) { return null; }

    if (curr.type === 'call_expression') {
      const fn = curr.childForFieldName?.('function');
      if (fn?.text === 'require') {
        return curr;
      }
    }

    if (curr.type === 'member_expression') {
      let obj = curr.childForFieldName?.('object');
      while (
        obj &&
        (obj.type === 'as_expression' ||
          obj.type === 'type_assertion' ||
          obj.type === 'parenthesized_expression' ||
          obj.type === 'non_null_expression')
      ) {
        obj = obj.childForFieldName?.('expression') ?? obj.namedChildren?.[0];
      }
      if (obj?.type === 'call_expression') {
        const fn = obj.childForFieldName?.('function');
        if (fn?.text === 'require') {
          return obj;
        }
      }
    }

    return null;
  }

  private isCommonJsRequire(node: any): boolean {
    if (!node) { return false; }
    if (node.type !== 'lexical_declaration' && node.type !== 'variable_declaration') {
      return false;
    }
    let declaratorCount = 0;
    let requireCount = 0;
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child.type === 'variable_declarator') {
        declaratorCount++;
        const valNode = child.childForFieldName?.('value');
        if (this.getRequireCall(valNode)) {
          requireCount++;
        }
      }
    }
    return declaratorCount > 0 && declaratorCount === requireCount;
  }

  private collectBindingNames(p: any, out: string[]): void {
    if (!p) { return; }
    switch (p.type) {
      case 'identifier':
      case 'shorthand_property_identifier_pattern': {
        const text = p.text?.trim();
        // No KEYWORDS check: it lists words from other languages too (type, use,
        // not...), which are ordinary names here, and JS reserved words can't be bindings.
        if (text && /^[A-Za-z_$][\w$]*$/.test(text)) {
          out.push(text);
        }
        return;
      }
      case 'pair_pattern':
        this.collectBindingNames(p.childForFieldName?.('value'), out);
        return;
      case 'object_assignment_pattern':
      case 'assignment_pattern':
        this.collectBindingNames(p.childForFieldName?.('left'), out);
        return;
      default:
        for (const c of p.namedChildren ?? []) {
          this.collectBindingNames(c, out);
        }
    }
  }

  private extractCommonJsRequires(
    node: any,
    content: string
  ): Array<{ source: string; names: string[]; signature: string; line: number; endLine: number }> {
    if (node.type !== 'lexical_declaration' && node.type !== 'variable_declaration') {
      return [];
    }

    const results: Array<{ source: string; names: string[]; signature: string; line: number; endLine: number }> = [];

    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child.type !== 'variable_declarator') { continue; }

      const valNode = child.childForFieldName?.('value');
      const requireCall = this.getRequireCall(valNode);
      if (!requireCall) { continue; }

      const argsNode = requireCall.childForFieldName?.('arguments');
      if (!argsNode) { continue; }

      let source: string | null = null;
      for (let j = 0; j < argsNode.childCount; j++) {
        const arg = argsNode.child(j);
        if (arg.type === 'string' || arg.type === 'string_literal') {
          source = arg.text.replace(/['"`]/g, '').trim();
          break;
        }
      }
      if (!source) { continue; }

      const nameNode = child.childForFieldName?.('name');
      if (!nameNode) { continue; }

      const names: string[] = [];
      this.collectBindingNames(nameNode, names);

      const uniqueNames = [...new Set(names)];
      if (uniqueNames.length === 0) { continue; }

      const line = child.startPosition.row + 1;
      const endLine = child.endPosition.row + 1;
      const rawSig = content.slice(node.startIndex, node.endIndex).trim();
      const signature = rawSig.replace(/\s+/g, ' ').slice(0, 200);

      results.push({
        source,
        names: uniqueNames,
        signature,
        line,
        endLine,
      });
    }

    return results;
  }

  // ── Params extraction ─────────────────────────────────────────────────────

  private extractParams(paramsNode: any, _content: string): Param[] | undefined {
    if (!paramsNode) { return undefined; }
    const params: Param[] = [];

    for (let i = 0; i < paramsNode.childCount; i++) {
      const child = paramsNode.child(i);
      // Python parameter nodes carry no uniform name field: `typed_parameter`
      // and both splat patterns only expose the identifier as a named child.
      if (child.type === 'typed_parameter' || child.type === 'typed_default_parameter'
          || child.type === 'list_splat_pattern' || child.type === 'dictionary_splat_pattern') {
        const nameNode = child.childForFieldName?.('name')
          ?? (child.namedChildren ?? []).find((c: any) => c.type === 'identifier');
        const name = nameNode?.text?.trim();
        if (name && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)) {
          params.push({
            name,
            type:         child.childForFieldName?.('type')?.text?.trim(),
            defaultValue: child.childForFieldName?.('value')?.text?.trim(),
            rest:         child.type === 'list_splat_pattern' || child.type === 'dictionary_splat_pattern',
          });
        }
        continue;
      }
      if (['identifier', 'required_parameter', 'optional_parameter',
           'rest_parameter', 'default_parameter', 'typed_parameter',
           'assignment_pattern', 'rest_pattern', 'object_pattern', 'array_pattern'].includes(child.type)) {
        // JavaScript's `p = 1` is an assignment_pattern; TypeScript's is a
        // required_parameter with a `value`.
        const nameNode = child.childForFieldName?.('pattern') ?? child.childForFieldName?.('name')
          ?? child.childForFieldName?.('left') ?? child;
        const typeNode = child.childForFieldName?.('type');
        const defNode  = child.childForFieldName?.('value') ?? child.childForFieldName?.('right');

        if (nameNode.type === 'object_pattern' || nameNode.type === 'array_pattern') {
          const names: string[] = [];
          this.collectBindingNames(nameNode, names);
          for (const name of new Set(names)) { params.push({ name, rest: false }); }
        } else {
          const name     = nameNode.text.replace(/^\.\.\./, '').trim();
          // IdentifierName, not just ASCII: JavaScript allows letters, letter
          // numbers, marks, decimal digits and connector punctuation after the
          // first character (e.g. `función`, `значение`, `ñame`).
          if (name && /^[\p{L}\p{Nl}$_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$]*$/u.test(name)) {
            params.push({
              name,
              type:         typeNode?.text?.replace(/^:\s*/, '').trim(),
              defaultValue: defNode?.text?.trim(),
              rest:         child.text.startsWith('...'),
            });
          }
        }
      }
    }
    return params.length > 0 ? params : undefined;
  }

  // ── Modifier extraction ───────────────────────────────────────────────────

  private extractModifiers(node: any, _content: string): string[] {
    const mods: string[] = [];
    const modKeywords = new Set(['export', 'default', 'async', 'public', 'private',
                                  'protected', 'static', 'abstract', 'readonly', 'override']);
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (modKeywords.has(child.type) || modKeywords.has(child.text)) {
        mods.push(child.text.trim());
      }
    }
    // Check parent for export
    if (node.parent?.type === 'export_statement') { mods.push('export'); }
    return [...new Set(mods)];
  }

  // ── Doc comment extraction ────────────────────────────────────────────────

  private extractDocComment(node: any, lines: string[]): string | undefined {
    const startLine = node.startPosition.row;
    const docLines: string[] = [];
    let i = startLine - 1;
    while (i >= 0) {
      const l = lines[i]?.trim() ?? '';
      if (l.startsWith('//') || l.startsWith('*') || l.startsWith('/*') || l.startsWith('#')) {
        docLines.unshift(l.replace(/^\/\/\s?|^\*\s?|^#\s?|^\/\*\*?\s?/, ''));
        i--;
      } else { break; }
    }
    return docLines.length > 0 ? docLines.join(' ').trim() : undefined;
  }

  // ── Scope analysis (same logic as before, now applied to real AST bodies) ─

  private stripStringsAndComments(code: string, language: string = 'javascript'): string {
    const python = language === 'python';
    let result = '';
    let i = 0;
    const len = code.length;
    while (i < len) {
      const char = code[i];
      const next = code[i + 1];

      if (!python && char === '/' && next === '/') {
        i += 2;
        while (i < len && code[i] !== '\n') { i++; }
      } else if (!python && char === '/' && next === '*') {
        i += 2;
        while (i < len && !(code[i] === '*' && code[i + 1] === '/')) { i++; }
        i += 2;
      } else if (python && char === '#') {
        while (i < len && code[i] !== '\n') { i++; }
      } else if (python && (code.startsWith('"""', i) || code.startsWith("'''", i))) {
        const fence = code.slice(i, i + 3);
        i += 3;
        while (i < len && !code.startsWith(fence, i)) {
          if (code[i] === '\\') { i += 2; }
          else { i++; }
        }
        i += 3;
      } else if (char === '"' || char === "'") {
        const quote = char;
        i++;
        while (i < len && code[i] !== quote) {
          if (code[i] === '\\') { i += 2; }
          else { i++; }
        }
        i++;
      } else if (char === '`') {
        i++;
        while (i < len && code[i] !== '`') {
          if (code[i] === '\\') { i += 2; }
          else { i++; }
        }
        i++;
      } else if (!python && char === '/') {
        let j = i + 1;
        let isRegex = false;
        while (j < len && code[j] !== '\n') {
          if (code[j] === '\\') {
            j += 2;
          } else if (code[j] === '/') {
            isRegex = true;
            break;
          } else {
            j++;
          }
        }
        if (isRegex) {
          i = j + 1;
        } else {
          result += char;
          i++;
        }
      } else {
        result += char;
        i++;
      }
    }
    return result;
  }

  private stripTypeAnnotations(code: string): string {
    let result = '';
    let i = 0;
    const len = code.length;
    while (i < len) {
      if (code[i] === ':') {
        let j = i + 1;
        let depth = 0;
        let angleDepth = 0;
        let foundEnd = false;
        let hasSeenNonWhitespace = false;
        while (j < len) {
          const c = code[j];
          if (c === ' ' || c === '\t' || c === '\r') {
            j++;
            continue;
          }
          if (c === '{' || c === '[' || c === '(') {
            if (c === '{' && depth === 0 && hasSeenNonWhitespace) {
              foundEnd = true;
              break;
            }
            depth++;
            j++;
            hasSeenNonWhitespace = true;
          } else if (c === '}' || c === ']' || c === ')') {
            if (depth > 0) {
              depth--;
              j++;
            } else {
              foundEnd = true;
              break;
            }
            hasSeenNonWhitespace = true;
          } else if (c === '<') {
            angleDepth++;
            j++;
            hasSeenNonWhitespace = true;
          } else if (c === '>') {
            if (angleDepth > 0) {
              angleDepth--;
              j++;
            } else {
              j++;
            }
            hasSeenNonWhitespace = true;
          } else if (c === '=' || c === ';') {
            if (depth === 0) {
              foundEnd = true;
              break;
            } else {
              j++;
            }
            hasSeenNonWhitespace = true;
          } else if (c === ',' || c === '\n') {
            if (depth === 0) {
              foundEnd = true;
              break;
            } else {
              j++;
            }
            hasSeenNonWhitespace = true;
          } else {
            j++;
            hasSeenNonWhitespace = true;
          }
        }
        if (foundEnd) {
          i = j;
        } else {
          result += code[i];
          i++;
        }
      } else {
        result += code[i];
        i++;
      }
    }
    return result;
  }

  private extractNestedParameters(body: string): string[] {
    const params: string[] = [];

    // 1. Arrow functions with parentheses: (a, b) =>
    const arrowParenPat = /\(([^()]*?)\)\s*=>/g;
    let m: RegExpExecArray | null;
    while ((m = arrowParenPat.exec(body)) !== null) {
      const rawParams = m[1];
      rawParams.split(',').forEach(p => {
        const name = p.trim().replace(/[{}[\]]/g, '').split(':')[0].trim();
        if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)) {
          params.push(name);
        }
      });
    }

    // 2. Arrow functions without parentheses: a =>
    const arrowNoParenPat = /(?<!\w)([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=>/g;
    while ((m = arrowNoParenPat.exec(body)) !== null) {
      params.push(m[1]);
    }

    // 3. Regular functions: function foo(a, b)
    const funcPat = /\bfunction\s*\w*\s*\(([^()]*?)\)/g;
    while ((m = funcPat.exec(body)) !== null) {
      const rawParams = m[1];
      rawParams.split(',').forEach(p => {
        const name = p.trim().replace(/[{}[\]]/g, '').split(':')[0].trim();
        if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)) {
          params.push(name);
        }
      });
    }

    return params;
  }

  // Each `.parent` is a call into tree-sitter's WASM that allocates a new node,
  // and analyseScope asks about the same identifiers repeatedly (two passes per
  // body, again for every enclosing function), so read it once per level and
  // memoize the answer per node for the current tree.
  private declarationCache = new Map<number, boolean>();

  private isDeclarationIdentifier(n: any): boolean {
    const cached = this.declarationCache.get(n.id);
    if (cached !== undefined) { return cached; }
    const result = this.computeIsDeclarationIdentifier(n);
    this.declarationCache.set(n.id, result);
    return result;
  }

  private computeIsDeclarationIdentifier(n: any): boolean {
    let curr = n;
    while (curr) {
      const parent = curr.parent;
      const pType = parent?.type;
      if (!pType) { break; }
      if (pType === 'function_declaration' && parent.childForFieldName('name')?.id === curr.id) { return true; }
      if (pType === 'class_declaration' && parent.childForFieldName('name')?.id === curr.id) { return true; }
      if (pType === 'method_definition' && parent.childForFieldName('name')?.id === curr.id) { return true; }
      if (pType === 'variable_declarator' && parent.childForFieldName('name')?.id === curr.id) { return true; }
      if (pType === 'formal_parameters') { return true; }
      if (pType === 'arrow_function' && parent.childForFieldName('parameter')?.id === curr.id) { return true; }
      if (pType === 'catch_clause' && parent.childForFieldName('parameter')?.id === curr.id) { return true; }
      if (pType === 'import_specifier' || pType === 'import_clause' || pType === 'namespace_import') { return true; }
      if (pType === 'pair' && parent.childForFieldName('key')?.id === curr.id) { return true; }
      if (pType === 'for_in_statement' && parent.childForFieldName('left')?.id === curr.id) { return true; }
      curr = parent;
    }
    return false;
  }

  private collectParentScopes(node: any, language: string, content: string): string[] {
    const parentVars: string[] = [];
    const query = LANG_QUERIES[language];
    if (!query) { return []; }

    let curr = node.parent;
    while (curr) {
      // 1. If it's a function or method definition, collect its parameters
      if (FUNCTION_AST_TYPES.has(curr.type)) {
        const paramsField = query.paramsField;
        const paramsNode = paramsField ? curr.childForFieldName?.(paramsField) : null;
        if (paramsNode) {
          const params = this.extractParams(paramsNode, content);
          if (params) {
            params.forEach(p => parentVars.push(p.name));
          }
        }
      }

      // 2. If it's a statement block, look at all declaration statements inside it
      if (curr.type === 'statement_block') {
        for (let i = 0; i < curr.childCount; i++) {
          const child = curr.child(i);
          // Only look at children that appear BEFORE our node starts
          if (child.startIndex >= node.startIndex) { break; }
          
          const ourType = query.nodeTypes[child.type];
          if (ourType === 'variable' && this.isCommonJsRequire(child)) { continue; }
          if (ourType === 'variable' || ourType === 'function' || ourType === 'class' || ourType === 'interface' || ourType === 'enum') {
            const name = this.getNodeName(child, query.nameField, content);
            if (name) { parentVars.push(name); }
          }
        }
      }

      curr = curr.parent;
    }

    return parentVars;
  }

  private analyseScope(
    body: string, params: Param[],
    fileImportedNames: string[], fileModuleLevelVars: string[],
    language: string,
    fileDefinedSymbols: string[] = [],
    bodyAstNode: any = null,
    parentVars: string[] = []
  ): { undefinedRefs: string[]; localVars: string[]; instantiates: string[] } {
    const withoutStrings = this.stripStringsAndComments(body, language);
    const cleanBody = this.stripTypeAnnotations(withoutStrings);
    const localVars: string[] = [];
    const localPatterns: RegExp[] = language === 'python'
      ? [/^\s*(\w+)\s*=/gm, /for\s+(\w+)\s+in/g, /except\s+\w+\s+as\s+(\w+)/g]
      : [/(?:const|let|var)\s+(\w+)/g, /(?:const|let|var)\s+\{([^}]+)\}/g,
         /(?:const|let|var)\s+\[([^\]]+)\]/g,
         /for\s*\(\s*(?:const|let|var)\s+(\w+)/g, /catch\s*\(\s*(\w+)\s*\)/g];

    for (const pat of localPatterns) {
      pat.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pat.exec(cleanBody)) !== null) {
        let cap = m[1];
        if (!cap) { continue; }
        cap = cap.trim();
        if (cap.includes(',')) {
          cap.split(',').map(s => s.trim().replace(/[:\s=].*/, ''))
            .filter(s => /^\w+$/.test(s)).forEach(v => localVars.push(v));
        } else if (/^\w+$/.test(cap)) { localVars.push(cap); }
      }
    }

    // Extract parameters from nested arrow functions or callbacks inside the body
    if (language === 'typescript' || language === 'javascript' || language === 'tsx') {
      const nestedParams = this.extractNestedParameters(cleanBody);
      localVars.push(...nestedParams);
    }

    const JS_BUILTINS = new Set([
      'console','process','require','module','exports','__dirname','__filename',
      'setTimeout','setInterval','clearTimeout','clearInterval','Promise','Error',
      'JSON','Math','Object','Array','String','Number','Boolean','Date','RegExp',
      'Map','Set','WeakMap','WeakSet','Symbol','Buffer','global','window','document',
      'undefined','null','true','false','NaN','Infinity','this','super','arguments',
      'async','await','typeof','instanceof','new','delete','void','throw','return',
      'if','else','for','while','do','switch','case','break','continue',
      'try','catch','finally','class','extends','import','export',
      'const','let','var','function','yield','from','of','in',
      'fs','path','http','https','crypto','os','events','util',
      'decodeURIComponent','encodeURIComponent','decodeURI','encodeURI',
      'URL','URLSearchParams','fetch','Request','Response','Headers','parseInt',
      'parseFloat','isNaN','isFinite','structuredClone','AbortController','AbortSignal',
      // Language globals
      'globalThis','BigInt','Function','Proxy','Reflect','Intl','Iterator','WeakRef','escape','unescape',
      'TypeError','RangeError','SyntaxError','ReferenceError','EvalError','URIError','AggregateError',
      'ArrayBuffer','SharedArrayBuffer','DataView','Atomics','WebAssembly',
      'Int8Array','Uint8Array','Uint8ClampedArray','Int16Array','Uint16Array','Int32Array','Uint32Array',
      'Float32Array','Float64Array','BigInt64Array','BigUint64Array',
      // Node.js and web platform globals
      'setImmediate','clearImmediate','queueMicrotask','performance','navigator','location','history',
      'TextEncoder','TextDecoder','atob','btoa','Blob','File','FormData','FileReader',
      'ReadableStream','WritableStream','TransformStream','CompressionStream','DecompressionStream',
      'Event','CustomEvent','EventTarget','addEventListener','removeEventListener','dispatchEvent',
      'WebSocket','XMLHttpRequest','EventSource','BroadcastChannel','MessageChannel','Worker',
      'localStorage','sessionStorage','caches','indexedDB','HTMLElement','customElements','getComputedStyle',
      'requestAnimationFrame','cancelAnimationFrame','requestIdleCallback','cancelIdleCallback',
      'MutationObserver','ResizeObserver','IntersectionObserver','alert','confirm','prompt',
      'Bun','Deno',
    ]);

    // Names that Python resolves without an import. Kept separate so the
    // JavaScript list above is untouched.
    const PYTHON_BUILTINS = new Set([
      'abs','aiter','all','anext','any','ascii','bin','bool','breakpoint','bytearray',
      'bytes','callable','chr','classmethod','compile','complex','delattr','dict','dir',
      'divmod','enumerate','eval','exec','filter','float','format','frozenset','getattr',
      'globals','hasattr','hash','help','hex','id','input','int','isinstance','issubclass',
      'iter','len','list','locals','map','max','memoryview','min','next','object','oct',
      'open','ord','pow','print','property','range','repr','reversed','round','set',
      'setattr','slice','sorted','staticmethod','str','sum','super','tuple','type','vars',
      'zip','__import__','True','False','None','NotImplemented','Ellipsis',
      'BaseException','Exception','ArithmeticError','AssertionError','AttributeError',
      'EOFError','ImportError','IndexError','KeyError','KeyboardInterrupt','LookupError',
      'MemoryError','NameError','NotImplementedError','OSError','IOError','OverflowError',
      'RecursionError','RuntimeError','StopIteration','StopAsyncIteration','SyntaxError',
      'IndentationError','TabError','SystemError','SystemExit','TypeError','UnboundLocalError',
      'UnicodeError','UnicodeDecodeError','UnicodeEncodeError','UnicodeTranslateError',
      'ValueError','ZeroDivisionError',
    ]);

    const inScope = new Set([
      ...params.map(p => p.name),
      ...localVars, ...fileImportedNames, ...fileModuleLevelVars,
      ...fileDefinedSymbols,
      ...parentVars,
      ...JS_BUILTINS,
      ...(language === 'python' ? PYTHON_BUILTINS : []),
    ]);

    const instantiates: string[] = [];
    const newPat = /\bnew\s+([A-Z]\w*)\s*\(/g;
    let nm: RegExpExecArray | null;
    while ((nm = newPat.exec(cleanBody)) !== null) { instantiates.push(nm[1]); }

    const undefinedRefs: string[] = [];
    const seen = new Set<string>();

    if ((language === 'typescript' || language === 'javascript' || language === 'tsx') && bodyAstNode) {
      // Pass 1: pre-collect all local declaration identifiers inside the body node
      this.walkTree(bodyAstNode, (n: any) => {
        if (n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern' || n.type === 'shorthand_property_identifier') {
          if (this.isDeclarationIdentifier(n)) {
            inScope.add(n.text.trim());
          }
        }
      });

      // Pass 2: check reference identifiers
      this.walkTree(bodyAstNode, (n: any) => {
        if (n.type !== 'identifier') { return; }
        if (this.isDeclarationIdentifier(n)) { return; }
        const name = n.text.trim();
        // <div> is an HTML element, not a reference; <Missing /> still counts.
        if (/^[a-z]/.test(name) && n.parent?.type?.startsWith('jsx_') && n.parent.childForFieldName?.('name')?.id === n.id) { return; }
        if (seen.has(name) || inScope.has(name) || name.length <= 1) { return; }
        seen.add(name);
        undefinedRefs.push(name);
      });
    } else {
      // Fallback to regex-based reference scan (used for python or if bodyAstNode is not available)
      const usePat = /(?<![.\w])([a-zA-Z_$][a-zA-Z0-9_$]*)\s*(?:\(|\.)/g;
      let um: RegExpExecArray | null;
      while ((um = usePat.exec(cleanBody)) !== null) {
        const n = um[1];
        if (seen.has(n) || inScope.has(n) || n.length <= 1) { continue; }
        seen.add(n);
        undefinedRefs.push(n);
      }
    }

    return {
      undefinedRefs: [...new Set(undefinedRefs)],
      localVars:     [...new Set(localVars)],
      instantiates:  [...new Set(instantiates)],
    };
  }
}

// ─── Regex fallback (for languages without WASM grammars) ────────────────────
// Kept lean — only used when tree-sitter can't parse a file.

// A signature with the body brace on the next line still declares a method;
// nothing else after a call statement looks like an opener.
function opensBodyOnNextLine(lines: string[], i: number): boolean {
  for (let j = i + 1; j < lines.length && j <= i + 2; j++) {
    const next = lines[j].trim();
    if (next === '') { continue; }
    return next.startsWith('{');
  }
  return false;
}

class RegexFallbackParser {
  parse(filePath: string, content: string, language: string): ParsedFile {
    const lines = content.split('\n');
    const now   = Date.now();
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const callRefs: CallReference[] = [];

    const fileNode: GraphNode = {
      id: makeNodeId(filePath, '__file__', 0), type: 'file',
      name: path.basename(filePath), filePath,
      line: 0, endLine: lines.length, language,
      size: Buffer.byteLength(content),
      lastModified: fs.statSync(filePath).mtimeMs,
      hash: contentHash(content), updatedAt: now,
    };

    if (path.basename(filePath).toLowerCase() === 'package.json') {
      try {
        const pkgObj = JSON.parse(content);
        if (pkgObj.name) {
          fileNode.signature = `${pkgObj.name}@${pkgObj.version || '0.0.0'}`;
        }
      } catch { /* ignore invalid JSON */ }
    }

    nodes.push(fileNode);

    // If it's a simple config/metadata file, return just the file node
    if (['json', 'markdown', 'yaml', 'config'].includes(language)) {
      return { filePath, language, nodes, edges, callRefs, parseErrors: [] };
    }

    // A declaration opens a body: `{` on the line, `{` on the next one, or a
    // `def`/`func`/`fun` keyword. An indented `name(...)` line ending in `;`, or
    // one followed by another statement, is a call.
    const methodHead = `^\\s+(?:public\\s+|private\\s+|protected\\s+|static\\s+|async\\s+)*` +
      `(?!(?:if|for|while|switch|catch|foreach|using|lock|synchronized|with|elif|except|until|unless)\\b)`;
    const inlineBody = new RegExp(`${methodHead}(\\w+)\\s*\\([^;]*\\{`);
    const bodyBelow  = new RegExp(`${methodHead}(\\w+)\\s*\\([^;]*\\)(?:\\s+(?:const|noexcept|override|final|mutable))*\\s*$`);
    const keywordDeclaration = /^\s+(?:[\w@]+\s+)*(?:def|func|fun)\s+(?:<[^>]*>\s*)?(?:[\w:]+\s*\.\s*)?(\w+)/;
    const patterns: Array<{ r: RegExp; t: NodeType; opensBodyBelow?: boolean; declared?: boolean }> = [
      { r: /(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/,                     t: 'class'     },
      { r: /(?:export\s+)?interface\s+(\w+)/,                                  t: 'interface' },
      { r: /(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(/,                 t: 'function', declared: true },
      { r: /(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s+)?\(.*\)\s*=>/,      t: 'function', declared: true },
      { r: inlineBody,                                                        t: 'method'    },
      { r: bodyBelow,                                                         t: 'method', opensBodyBelow: true },
      { r: keywordDeclaration,                                                t: 'method', declared: true },
      { r: /^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=/,                     t: 'variable', declared: true },
    ];

    for (let i = 0; i < lines.length; i++) {
      for (const { r, t, opensBodyBelow, declared } of patterns) {
        const m = r.exec(lines[i]);
        if (!m || !m[1] || m[1] === '__file__') { continue; }
        if (opensBodyBelow && !opensBodyOnNextLine(lines, i)) { continue; }
        // Only a declaration keyword (def/func/fun/function/const...) proves that
        // a name like `setup` or `delete` is declared here (#40). Without one,
        // `describe("x") {` is a call with a trailing block (Swift, Kotlin).
        // Class names are matched case-sensitively: `class Test` is real,
        // "class for" is prose in a comment.
        if (!declared) {
          const word = t === 'class' || t === 'interface' ? m[1] : m[1].toLowerCase();
          if (KEYWORDS.has(word) || TEST_HOOKS.has(word)) { continue; }
        }
        if (isNodeModulePath(filePath) && ['function', 'method', 'variable', 'import'].includes(t)) { continue; }
        const nid = makeNodeId(filePath, m[1], i + 1);
        nodes.push({
          id: nid, type: t, name: m[1], filePath,
          line: i + 1, endLine: i + 50, language,
          signature: lines[i].trim().slice(0, 200),
          hash: contentHash(lines[i]), updatedAt: now,
        });
        edges.push({ id: makeEdgeId(fileNode.id, 'contains', nid), fromId: fileNode.id, toId: nid, type: 'contains' });
      }
    }

    return { filePath, language, nodes, edges, callRefs, parseErrors: [] };
  }
}

// ─── ASTParser — public API ───────────────────────────────────────────────────

export class ASTParser {
  private treeSitter  = new TreeSitterParser();
  private regexFallback = new RegexFallbackParser();
  private initPromise: Promise<void> | null = null;

  async ensureInit(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.treeSitter.init();
    }
    return this.initPromise;
  }

  getSupportedExtensions(): string[] { return Object.keys(EXTENSION_MAP); }

  getLanguageForFile(filePath: string): string | null {
    return EXTENSION_MAP[path.extname(filePath).toLowerCase()]?.language ?? null;
  }

  canParse(filePath: string): boolean {
    return this.getLanguageForFile(filePath) !== null;
  }

  async parseFileAsync(filePath: string): Promise<ParsedFile> {
    const ext = path.extname(filePath).toLowerCase();
    const isConfig = isConfigPath(filePath);
    const isNm = isNodeModulePath(filePath);

    let language = this.getLanguageForFile(filePath);
    if (!language) {
      if (ext === '.json') { language = 'json'; }
      else if (ext === '.md') { language = 'markdown'; }
      else if (ext === '.yml' || ext === '.yaml') { language = 'yaml'; }
      else if (isConfig || isNm) { language = 'config'; }
    }

    if (!language) {
      return { filePath, language: 'unknown', nodes: [], edges: [], callRefs: [], parseErrors: ['Unsupported extension'] };
    }

    let content: string;
    try { content = fs.readFileSync(filePath, 'utf-8'); }
    catch (e) { return { filePath, language, nodes: [], edges: [], callRefs: [], parseErrors: [`Cannot read: ${e}`] }; }

    if (!content.trim() || content.length > 1_000_000) {
      return { filePath, language, nodes: [], edges: [], callRefs: [], parseErrors: [] };
    }

    await this.ensureInit();

    if (['json', 'markdown', 'yaml', 'config'].includes(language)) {
      return this.regexFallback.parse(filePath, content, language);
    }

    // Try tree-sitter first — fall back to regex if language not supported
    if (this.treeSitter.isReady() && LANG_QUERIES[language]) {
      try {
        return await this.treeSitter.parseFile(filePath, content, language);
      } catch (e) {
        console.warn(`[CodeLens] tree-sitter failed for ${filePath}, using regex fallback:`, e);
      }
    }

    return this.regexFallback.parse(filePath, content, language);
  }

  // Synchronous wrapper for backward compat (uses regex only)
  parseFile(filePath: string): ParsedFile {
    const ext = path.extname(filePath).toLowerCase();
    const isConfig = isConfigPath(filePath);
    const isNm = isNodeModulePath(filePath);

    let language = this.getLanguageForFile(filePath);
    if (!language) {
      if (ext === '.json') { language = 'json'; }
      else if (ext === '.md') { language = 'markdown'; }
      else if (ext === '.yml' || ext === '.yaml') { language = 'yaml'; }
      else if (isConfig || isNm) { language = 'config'; }
    }

    if (!language) {
      return { filePath, language: 'unknown', nodes: [], edges: [], callRefs: [], parseErrors: ['Unsupported'] };
    }
    let content: string;
    try { content = fs.readFileSync(filePath, 'utf-8'); }
    catch (e) { return { filePath, language, nodes: [], edges: [], callRefs: [], parseErrors: [`Cannot read: ${e}`] }; }
    if (!content.trim() || content.length > 1_000_000) {
      return { filePath, language, nodes: [], edges: [], callRefs: [], parseErrors: [] };
    }
    return this.regexFallback.parse(filePath, content, language);
  }
}
