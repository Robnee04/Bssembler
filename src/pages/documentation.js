/*
 * Lightweight, dependency-free syntax highlighter for the code examples in
 * documentation.html.
 *
 * Supported languages:
 *   bscript  - default for <pre><code> blocks
 *   bssembly - selected with data-lang="bssembly" on the <pre> or <code>
 *   bsrom    - selected with data-lang="bsrom" on the <pre> or <code>
 *
 * The highlighter only builds DOM text nodes and <span> elements, so source
 * text is never interpreted as HTML. Whitespace and newlines are preserved
 * exactly. Blocks are marked with data-highlighted to make repeated calls
 * idempotent.
 */
(function () {
  'use strict';

  var TOKEN_CLASSES = {
    comment: 'tok-comment',
    keyword: 'tok-keyword',
    fn: 'tok-function',
    number: 'tok-number',
    label: 'tok-label',
    operator: 'tok-operator',
    string: 'tok-string',
    punctuation: 'tok-punctuation',
    base64: 'tok-base64',
    plain: null
  };

  // Label forms used by both Bscript and Bssembly: loc:name / to:name (any case).
  var LABEL_RE = /^(?:loc|to):[A-Za-z0-9_]+/i;

  // Decimal, decimal-with-fraction, hex, and u16-suffixed numeric literals.
  var NUMBER_RE = /^(?:0[xX][0-9A-Fa-f]+|\d+(?:\.\d+)?)(?:[uU]16)?/;

  // Identifiers/words. Digits are allowed after the first character.
  var WORD_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

  var BSROM_KEYWORD_RE = /^(?:BSROM|BANK)$/i;
  var BSROM_BASE64_RE = /^[A-Za-z0-9+/=]+$/;

  function isIdentifierStart(ch) {
    return (ch >= 'A' && ch <= 'Z') ||
           (ch >= 'a' && ch <= 'z') ||
           ch === '_';
  }

  function isDigit(ch) {
    return ch >= '0' && ch <= '9';
  }

  function isWordChar(ch) {
    return !!ch && (
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= 'a' && ch <= 'z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '_'
    );
  }

  function isPunctuation(ch) {
    return ch === '(' || ch === ')' || ch === ',';
  }

  function addToken(tokens, kind, text) {
    if (!text) return;
    var last = tokens.length ? tokens[tokens.length - 1] : null;
    if (kind === 'plain' && last && last.kind === 'plain') {
      last.text += text;
    } else {
      tokens.push({ kind: kind, text: text });
    }
  }

  // Reads a single- or double-quoted string, honoring backslash escapes.
  // An unterminated string stops at the end of its line so it cannot swallow
  // the rest of the program.
  function readString(source, start) {
    var quote = source.charAt(start);
    var i = start + 1;
    while (i < source.length) {
      var ch = source.charAt(i);
      if (ch === '\\' && i + 1 < source.length) {
        var next = source.charAt(i + 1);
        if (next !== '\n' && next !== '\r') {
          i += 2;
          continue;
        }
      }
      if (ch === quote) {
        i++;
        break;
      }
      if (ch === '\n' || ch === '\r') break;
      i++;
    }
    return i;
  }

  function readWord(source, start) {
    var match = WORD_RE.exec(source.slice(start));
    return match ? match[0] : '';
  }

  // Returns the end index of a clean numeric literal, or 0 if the characters
  // at this position are part of a longer word (for example 123abc).
  function readNumber(source, start) {
    var match = NUMBER_RE.exec(source.slice(start));
    if (!match) return 0;
    var end = start + match[0].length;
    if (end < source.length && isWordChar(source.charAt(end))) return 0;
    return end;
  }

  // Returns the full loc:name / to:name text when present at the position.
  function readLabel(source, start) {
    if (start > 0 && isWordChar(source.charAt(start - 1))) return null;
    var match = LABEL_RE.exec(source.slice(start));
    return match ? match[0] : null;
  }

  // True when an identifier is immediately followed by "(" (horizontal
  // whitespace before the parenthesis is allowed).
  function isCallIdentifier(source, afterWord) {
    var i = afterWord;
    while (source.charAt(i) === ' ' || source.charAt(i) === '\t') i++;
    return source.charAt(i) === '(';
  }

  function readOperator(source, start) {
    var two = source.substr(start, 2);
    if (two === '+=' || two === '-=' || two === '*=') return two;

    var ch = source.charAt(start);
    if (ch === '+' || ch === '-' || ch === '*' || ch === '=') return ch;
    return '';
  }

  function tokenizeBscript(source) {
    var tokens = [];
    var i = 0;
    var len = source.length;

    while (i < len) {
      var ch = source.charAt(i);

      // Comments run from ";" to the end of the line and take precedence over
      // every other token type.
      if (ch === ';') {
        var commentEnd = i + 1;
        while (commentEnd < len &&
               source.charAt(commentEnd) !== '\n' &&
               source.charAt(commentEnd) !== '\r') {
          commentEnd++;
        }
        addToken(tokens, 'comment', source.slice(i, commentEnd));
        i = commentEnd;
        continue;
      }

      // Quoted strings (unless already consumed as part of a comment).
      if (ch === '"' || ch === "'") {
        var stringEnd = readString(source, i);
        addToken(tokens, 'string', source.slice(i, stringEnd));
        i = stringEnd;
        continue;
      }

      if (isIdentifierStart(ch)) {
        // Labels: loc:name and to:name, with a case-insensitive prefix.
        var label = readLabel(source, i);
        if (label) {
          addToken(tokens, 'label', label);
          i += label.length;
          continue;
        }

        var word = readWord(source, i);
        var wordEnd = i + word.length;

        if (word.toLowerCase() === 'var') {
          addToken(tokens, 'keyword', word);
        } else if (isCallIdentifier(source, wordEnd)) {
          // Any identifier used as a call target is highlighted as a function.
          addToken(tokens, 'fn', word);
        } else {
          // Variables and other identifiers remain plain text.
          addToken(tokens, 'plain', word);
        }
        i = wordEnd;
        continue;
      }

      if (isDigit(ch)) {
        var numberEnd = readNumber(source, i);
        if (numberEnd > i) {
          addToken(tokens, 'number', source.slice(i, numberEnd));
          i = numberEnd;
        } else {
          addToken(tokens, 'plain', ch);
          i++;
        }
        continue;
      }

      var op = readOperator(source, i);
      if (op) {
        addToken(tokens, 'operator', op);
        i += op.length;
        continue;
      }

      if (isPunctuation(ch)) {
        addToken(tokens, 'punctuation', ch);
        i++;
        continue;
      }

      // Whitespace and any other character stay as literal text.
      addToken(tokens, 'plain', ch);
      i++;
    }

    return tokens;
  }

  function tokenizeBssembly(source) {
    var tokens = [];
    var i = 0;
    var len = source.length;

    // True while only horizontal whitespace has been seen since the start of
    // the file or the last line break. This identifies a line-start mnemonic.
    var atLineStart = true;

    while (i < len) {
      var ch = source.charAt(i);

      if (ch === '\n' || ch === '\r') {
        addToken(tokens, 'plain', ch);
        atLineStart = true;
        i++;
        continue;
      }

      if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
        addToken(tokens, 'plain', ch);
        i++;
        continue;
      }

      // Comments run from ";" to the end of the line. A line that starts with
      // a comment is consumed entirely, leaving the next line as line start.
      if (ch === ';') {
        var commentEnd = i + 1;
        while (commentEnd < len &&
               source.charAt(commentEnd) !== '\n' &&
               source.charAt(commentEnd) !== '\r') {
          commentEnd++;
        }
        addToken(tokens, 'comment', source.slice(i, commentEnd));
        atLineStart = false;
        i = commentEnd;
        continue;
      }

      if (ch === '"' || ch === "'") {
        var stringEnd = readString(source, i);
        addToken(tokens, 'string', source.slice(i, stringEnd));
        atLineStart = false;
        i = stringEnd;
        continue;
      }

      if (isIdentifierStart(ch)) {
        // LOC:name and TO:name labels may appear at line start or inline.
        var label = readLabel(source, i);
        if (label) {
          addToken(tokens, 'label', label);
          atLineStart = false;
          i += label.length;
          continue;
        }

        var word = readWord(source, i);
        var wordEnd = i + word.length;

        // The first word on a line is a mnemonic unless it is followed by a
        // colon (which would make it a non-label directive/prefix).
        if (atLineStart && source.charAt(wordEnd) !== ':') {
          addToken(tokens, 'fn', word);
        } else {
          addToken(tokens, 'plain', word);
        }
        atLineStart = false;
        i = wordEnd;
        continue;
      }

      if (isDigit(ch)) {
        var numberEnd = readNumber(source, i);
        if (numberEnd > i) {
          addToken(tokens, 'number', source.slice(i, numberEnd));
          atLineStart = false;
          i = numberEnd;
        } else {
          addToken(tokens, 'plain', ch);
          atLineStart = false;
          i++;
        }
        continue;
      }

      var op = readOperator(source, i);
      if (op) {
        addToken(tokens, 'operator', op);
        atLineStart = false;
        i += op.length;
        continue;
      }

      if (isPunctuation(ch)) {
        addToken(tokens, 'punctuation', ch);
        atLineStart = false;
        i++;
        continue;
      }

      addToken(tokens, 'plain', ch);
      atLineStart = false;
      i++;
    }

    return tokens;
  }

  // Scans a BSROM header/keyword line into keywords, numbers and punctuation.
  // Base64 payload lines are detected and emitted as a whole before this runs.
  function scanBsromContent(line, tokens) {
    var i = 0;
    var len = line.length;

    while (i < len) {
      var ch = line.charAt(i);

      if (ch === ';') {
        addToken(tokens, 'comment', line.slice(i));
        break;
      }

      if (ch === '"' || ch === "'") {
        var stringEnd = readString(line, i);
        addToken(tokens, 'string', line.slice(i, stringEnd));
        i = stringEnd;
        continue;
      }

      if (isIdentifierStart(ch)) {
        var word = readWord(line, i);
        if (BSROM_KEYWORD_RE.test(word)) {
          addToken(tokens, 'keyword', word);
        } else {
          addToken(tokens, 'plain', word);
        }
        i += word.length;
        continue;
      }

      if (isDigit(ch)) {
        var numberEnd = readNumber(line, i);
        if (numberEnd > i) {
          addToken(tokens, 'number', line.slice(i, numberEnd));
          i = numberEnd;
        } else {
          addToken(tokens, 'plain', ch);
          i++;
        }
        continue;
      }

      var op = readOperator(line, i);
      if (op) {
        addToken(tokens, 'operator', op);
        i += op.length;
        continue;
      }

      if (isPunctuation(ch)) {
        addToken(tokens, 'punctuation', ch);
        i++;
        continue;
      }

      addToken(tokens, 'plain', ch);
      i++;
    }
  }

  function highlightBsromLine(line, tokens) {
    // Preserve indentation as plain text before classifying the line.
    var start = 0;
    while (start < line.length &&
           (line.charAt(start) === ' ' || line.charAt(start) === '\t')) {
      start++;
    }
    if (start > 0) addToken(tokens, 'plain', line.slice(0, start));
    if (start >= line.length) {
      addToken(tokens, 'plain', line.slice(start));
      return;
    }

    var content = line.slice(start);

    // A line whose first non-whitespace character is ";" is a comment line.
    if (content.charAt(0) === ';') {
      addToken(tokens, 'comment', content);
      return;
    }

    // Separate trailing horizontal whitespace so line-type tests only inspect
    // the actual content, while the whitespace is still preserved.
    var contentEnd = content.length;
    while (contentEnd > 0 &&
           (content.charAt(contentEnd - 1) === ' ' ||
            content.charAt(contentEnd - 1) === '\t')) {
      contentEnd--;
    }
    var core = content.slice(0, contentEnd);
    var trailing = content.slice(contentEnd);

    // Literal abbreviation line ("..." standing for more base64 lines).
    if (core === '...') {
      addToken(tokens, 'punctuation', core);
      if (trailing) addToken(tokens, 'plain', trailing);
      return;
    }

    // Base64 payload lines: only base64 characters and longer than 8 chars.
    if (core.length > 8 && BSROM_BASE64_RE.test(core)) {
      addToken(tokens, 'base64', core);
      if (trailing) addToken(tokens, 'plain', trailing);
      return;
    }

    // Header/BANK lines such as "BSROM 1" and "BANK 0 256".
    scanBsromContent(content, tokens);
  }

  function tokenizeBsrom(source) {
    var tokens = [];
    var pos = 0;
    var len = source.length;

    while (pos < len) {
      var lineEnd = pos;
      while (lineEnd < len &&
             source.charAt(lineEnd) !== '\n' &&
             source.charAt(lineEnd) !== '\r') {
        lineEnd++;
      }

      highlightBsromLine(source.slice(pos, lineEnd), tokens);

      if (lineEnd < len) {
        var newlineEnd = lineEnd + 1;
        // Keep CRLF as one plain text token.
        if (source.charAt(lineEnd) === '\r' &&
            newlineEnd < len &&
            source.charAt(newlineEnd) === '\n') {
          newlineEnd++;
        }
        addToken(tokens, 'plain', source.slice(lineEnd, newlineEnd));
        pos = newlineEnd;
      } else {
        pos = lineEnd;
      }
    }

    return tokens;
  }

  function tokenize(source, language) {
    if (language === 'bssembly') return tokenizeBssembly(source);
    if (language === 'bsrom') return tokenizeBsrom(source);
    return tokenizeBscript(source);
  }

  function renderTokens(code, tokens) {
    var fragment = document.createDocumentFragment();

    for (var i = 0; i < tokens.length; i++) {
      var token = tokens[i];
      if (token.kind === 'plain') {
        fragment.appendChild(document.createTextNode(token.text));
      } else {
        var span = document.createElement('span');
        span.className = TOKEN_CLASSES[token.kind];
        span.appendChild(document.createTextNode(token.text));
        fragment.appendChild(span);
      }
    }

    // Replace children without parsing any HTML.
    code.textContent = '';
    code.appendChild(fragment);
  }

  function resolveLanguage(code) {
    var pre = typeof code.closest === 'function' ? code.closest('pre') : code.parentElement;

    var preLang = pre && pre.dataset && pre.dataset.lang ? pre.dataset.lang.trim().toLowerCase() : '';
    var codeLang = code.dataset && code.dataset.lang ? code.dataset.lang.trim().toLowerCase() : '';
    var lang = preLang || codeLang || 'bscript';

    if (lang === 'bssembly' || lang === 'bsrom') return lang;
    return 'bscript';
  }

  function highlightBlock(code) {
    if (!code || code.dataset.highlighted === 'true') return;

    var language = resolveLanguage(code);
    var source = code.textContent || '';
    var tokens = tokenize(source, language);

    renderTokens(code, tokens);
    code.dataset.highlighted = 'true';
  }

  function highlightDocumentation() {
    var blocks = document.querySelectorAll('pre code');
    for (var i = 0; i < blocks.length; i++) {
      highlightBlock(blocks[i]);
    }
  }

  // With defer this normally runs immediately (readyState is "interactive").
  // If loaded earlier, wait for the document to finish parsing.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', highlightDocumentation, { once: true });
  } else {
    highlightDocumentation();
  }
})();
