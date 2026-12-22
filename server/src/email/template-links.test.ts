import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { EMAIL_TEMPLATE_KEYS } from '@ferrum-nexus/shared';

import { NexusError } from '../lib/errors.js';
import type { LinkPolicyConfig } from './link-policy.js';
import {
  checkUrlVariables,
  compileRawHtml,
  compileTemplate,
  templateUrlVariables,
  TEMPLATE_LINK_HOSTS_SETTING,
} from './template-links.js';
import { DEFAULT_EMAIL_TEMPLATES, PLACEHOLDER, renderTemplate } from './templates.js';

const MALFORMED = /^malformed HTML \(/;
const NOT_A_LINK = /HTML/;
const PLACEHOLDER_REFUSED = /action URL|placeholder/;

const config: LinkPolicyConfig = {
  publicUrl: 'https://portal.test',
  emailTemplateAllowedLinkHosts: ['assets.example.test'],
};

/** The HTML that is mailed for `body_html`. */
function compile(body_html: string): string {
  return compileTemplate({ subject: 'Subject', body_html, body_text: 'Text' }, config).body_html;
}

/** What was refused in `body_html`; fails when nothing was. */
function refusal(body_html: string): string {
  try {
    const html = compile(body_html);
    return assert.fail(`${JSON.stringify(body_html)} was accepted as ${JSON.stringify(html)}`);
  } catch (error) {
    if (!(error instanceof NexusError)) throw error;
    assert.equal(error.code, 'VALIDATION_FAILED');
    const details = error.details as { field: string; construct: string; setting: string };
    assert.equal(details.field, 'body_html');
    assert.equal(details.setting, TEMPLATE_LINK_HOSTS_SETTING);
    return details.construct;
  }
}

/** A `<p>` with `style`, compiled. */
function compileStyle(style: string): string {
  return compile(`<p style='${style}'>x</p>`);
}

/**
 * The HTML body is rebuilt from a closed set of elements, attributes and
 * styles, so what is mailed is what was checked.
 */
describe('email template HTML', () => {
  it('compiles every built-in template and keeps its placeholders', () => {
    for (const key of EMAIL_TEMPLATE_KEYS) {
      const source = DEFAULT_EMAIL_TEMPLATES[key];
      const compiled = compileTemplate(source, config);
      assert.equal(compiled.subject, source.subject, key);
      assert.equal(compiled.body_text, source.body_text, key);
      assert.deepEqual(compiled.body_html.match(PLACEHOLDER), source.body_html.match(PLACEHOLDER));
      // The result is its own canonical form.
      assert.deepEqual(compileTemplate(compiled, config), compiled, key);
    }
  });

  it('writes one spelling of every tag, attribute, reference and link', () => {
    for (const [source, expected] of [
      [
        '<P Class=note>Tom &amp; Co &middot; <b>x</b></P>',
        '<p class="note">Tom &amp; Co · <b>x</b></p>',
      ],
      ['a<br/>b<hr />', 'a<br>b<hr>'],
      ['<p title=\'say "hi"\'>x</p>', '<p title="say &quot;hi&quot;">x</p>'],
      ['<p>1 &lt; 2 "ok" it&#39;s</p>', '<p>1 &lt; 2 "ok" it\'s</p>'],
      [
        '<table WIDTH=600 CellPadding=0><tr><td BGCOLOR=#fff>x</td></tr></table>',
        '<table width="600" cellpadding="0"><tr><td bgcolor="#fff">x</td></tr></table>',
      ],
      // A message has no base URL, so a relative link is made absolute.
      [
        '<a href="/catalog?a=1&amp;b=2">x</a>',
        '<a href="https://portal.test/catalog?a=1&amp;b=2">x</a>',
      ],
      ['<a href="#top">x</a>', '<a href="#top">x</a>'],
      [
        '<img src=HTTPS://ASSETS.EXAMPLE.TEST/a.png>',
        '<img src="https://assets.example.test/a.png">',
      ],
      ['<a href=" {{ portal_url }} ">x</a>', '<a href="{{portal_url}}">x</a>'],
      [
        '<html><head></head><body bgcolor="#fff"><p>x</p></body></html>',
        '<html><head></head><body bgcolor="#fff"><p>x</p></body></html>',
      ],
    ] as const) {
      assert.equal(compile(source), expected, source);
    }
  });

  it('splits attributes at ASCII whitespace only', () => {
    // The usual separators all work.
    for (const space of [' ', '\t', '\n', '\f', '\r\n']) {
      assert.equal(
        compile(`<a${space}title="x"${space}href="/a">x</a>`),
        '<a title="x" href="https://portal.test/a">x</a>',
        JSON.stringify(space),
      );
    }
    // Any other space character belongs to the name or value it touches, so
    // it never makes a listed attribute out of an unlisted one.
    for (const space of ['\u000b', '\u0085', '\u00a0', '\u2003', '\u2028', '\u3000', '\ufeff']) {
      for (const source of [
        `<a${space}href="{{reset_url}}">x</a>`,
        `<a title=x${space}href="{{reset_url}}">x</a>`,
        `<a title="x"${space}href="{{reset_url}}">x</a>`,
        `<a ${space}href="{{reset_url}}">x</a>`,
      ]) {
        assert.match(refusal(source), NOT_A_LINK, JSON.stringify(source));
      }
    }
  });

  it('refuses HTML with a parse error instead of repairing it', () => {
    for (const source of [
      '<a href="/a" href="/b">x</a>',
      '<a href="/a"title="x">y</a>',
      '<a href="/a',
      '<p',
      '<p title=a"b>x</p>',
      '<p title=a=b>x</p>',
      '<p ti"tle=x>y</p>',
      '1 < 2 <3',
      '</>',
      '&bogus;',
      '&#0;',
      'a\u0000b',
      'a\u0001b',
      '<?xml version="1.0"?>',
    ]) {
      assert.match(refusal(source), MALFORMED, JSON.stringify(source));
    }
    assert.equal(refusal('a<!-- note -->b'), 'HTML comment');
    assert.equal(refusal('<!DOCTYPE html><p>x</p>'), 'HTML doctype');
  });

  it('refuses every element and attribute that is not listed', () => {
    for (const tag of [
      'base',
      'button',
      'form',
      'iframe',
      'input',
      'link',
      'math',
      'meta',
      'script',
      'style',
      'svg',
      'template',
      'textarea',
      'title',
      'video',
      'x-card',
    ]) {
      assert.equal(refusal(`<${tag}>x`), `unsupported HTML tag '${tag}'`);
      assert.equal(refusal(`x</${tag}>`), `unsupported HTML tag '${tag}'`);
    }
    for (const attribute of [
      'action',
      'data-x',
      'download',
      'dynsrc',
      'formaction',
      'imagesrcset',
      'lowsrc',
      'onclick',
      'ping',
      'poster',
      'srcdoc',
      'srcset',
      'xlink:href',
    ]) {
      for (const tag of ['a', 'img', 'td']) {
        assert.equal(
          refusal(`<${tag} ${attribute}="/x">`),
          `unsupported HTML attribute '${attribute}' on <${tag}>`,
        );
      }
    }
    // A listed attribute is listed for its own elements only.
    assert.equal(refusal('<p href="/x">'), "unsupported HTML attribute 'href' on <p>");
    // A long name is not echoed back whole.
    assert.ok(refusal(`<${'x'.repeat(5000)}>`).length < 80);
  });

  it('checks the destination of every link attribute', () => {
    for (const source of [
      '<a href="VALUE">x</a>',
      '<img src="VALUE">',
      '<td background="VALUE">',
      '<p style="background-image:url(VALUE)">x</p>',
    ]) {
      for (const [value, reason] of [
        ['https://elsewhere.test/', "host 'elsewhere.test' in "],
        ['//elsewhere.test/', "host 'elsewhere.test' in "],
        ['http://portal.test/', "host 'portal.test' in "],
        ['https://portal.test:8443/', "host 'portal.test:8443' in "],
        ['https://user@portal.test/', 'URL credentials in '],
        ['ftp://portal.test/', 'unsupported scheme in '],
        ['mailto:ops@portal.test', 'unsupported scheme in '],
        // One reader takes these for a path, another for a host.
        ['https:elsewhere.test/', "URL scheme without '//' in "],
        ['https:/elsewhere.test/', "URL scheme without '//' in "],
        ['HTTP:portal.test/', "URL scheme without '//' in "],
      ] as const) {
        const construct = refusal(source.replace('VALUE', value));
        assert.ok(construct.startsWith(reason), `${source} ${value}: ${construct}`);
      }
      assert.ok(compile(source.replace('VALUE', '/a')).includes('https://portal.test/a'), source);
    }
    for (const value of [
      'ht\ntps:elsewhere.test',
      '\\\\elsewhere.test',
      '&#1;https:elsewhere.test',
    ]) {
      refusal(`<a href="${value}">x</a>`);
    }
  });

  it('checks an explicit URL in text and in inert attributes, and nothing else', () => {
    assert.equal(refusal('<p>https://elsewhere.test/</p>'), "host 'elsewhere.test' in text");
    assert.equal(
      refusal('<p title="https://elsewhere.test/">x</p>'),
      "host 'elsewhere.test' in text",
    );
    const plain = '<p title="Data: x">Big Data: Ops, Bob//Team, https://portal.test/about</p>';
    assert.equal(compile(plain), plain);
  });

  it('admits a sign-in link only as the whole target of an anchor', () => {
    for (const name of ['reset_url', 'verification_url']) {
      assert.equal(compile(`<a href="{{ ${name} }}">x</a>`), `<a href="{{${name}}}">x</a>`);
      for (const source of [
        `<p>{{${name}}}</p>`,
        `<p>&#123;&#123;${name}}}</p>`,
        `<a href="/?u={{${name}}}">x</a>`,
        `<a href="{{${name}}}{{portal_url}}">x</a>`,
        `<img src="{{${name}}}">`,
        `<td background="{{${name}}}">`,
        `<p title="{{${name}}}">x</p>`,
        `<p class="{{${name}}}">x</p>`,
        `<p style="background:url({{${name}}})">x</p>`,
      ]) {
        assert.match(refusal(source), PLACEHOLDER_REFUSED, source);
      }
    }
  });

  it('never writes a placeholder the source did not have', () => {
    // A URL parser drops the tab, which would otherwise join the braces.
    const compiled = compile('<a href="/?a={\t{reset_url}\t}">x</a>');
    assert.equal(compiled.match(PLACEHOLDER), null, compiled);
    assert.equal(compiled, '<a href="https://portal.test/?a=%7B%7Breset_url%7D%7D">x</a>');
  });

  it('confines every substituted value to text or a whole attribute', () => {
    const content = compileTemplate(
      {
        subject: '{{recipient_name}}',
        body_html: "<p>{{recipient_name}}</p><a href='{{portal_url}}'>x</a>",
        body_text: '{{recipient_name}}',
      },
      config,
    );
    assert.deepEqual(templateUrlVariables(content), ['portal_url']);
    const { html } = renderTemplate(content, {
      recipient_name: '"><img src=x>\'',
      portal_url: 'https://portal.test/?a="b"&c=<d>',
    });
    assert.equal(
      html,
      '<p>&quot;&gt;&lt;img src=x&gt;&#39;</p>' +
        '<a href="https://portal.test/?a=&quot;b&quot;&amp;c=&lt;d&gt;">x</a>',
    );
  });

  it('checks the value of each destination variable the template uses', () => {
    checkUrlVariables(['portal_url', 'api_url'], { portal_url: 'https://portal.test/' }, config);
    checkUrlVariables(['api_url'], { api_url: '', portal_url: 'https://elsewhere.test/' }, config);
    for (const value of ['https://elsewhere.test/', 'https:elsewhere.test/', 'data:,x']) {
      assert.throws(() => checkUrlVariables(['api_url'], { api_url: value }, config), NexusError);
    }
  });

  it('compiles substituted HTML on its own', () => {
    assert.equal(compileRawHtml('<P>Hi<BR/></P>', config), '<p>Hi<br></p>');
    for (const html of ['<p title="', '<a href=', 'x<', '<script>x</script>']) {
      assert.throws(() => compileRawHtml(html, config), NexusError, html);
    }
  });

  it('takes time proportional to the size of the template', () => {
    const size = 100_000;
    const started = performance.now();
    for (const source of [
      `<p ${Array.from({ length: size / 5 }, (_, index) => index.toString(36)).join(' ')}>`,
      `<p style="background:url(${' '.repeat(size)}">`,
      `<p style="color:${'-'.repeat(size)}!">`,
      `<p style="${'a'.repeat(size)}">`,
      '<b>'.repeat(size / 4) + '<',
      `<p title="${'{{ '.repeat(size / 4)}">x</p><`,
      `${'http:'.repeat(size / 5)}<`,
    ]) {
      refusal(source);
    }
    compile('<b>x</b>'.repeat(size / 8));
    compile(`<p style="${'color:red;'.repeat(size / 10)}">x</p>`);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 5000, `took ${Math.round(elapsed)} ms`);
  });
});

describe('email template inline styles', () => {
  it('keeps the usual declarations', () => {
    for (const style of [
      'font-family:"Segoe UI",Arial,sans-serif;font-size:15px;line-height:1.6;color:#1f2937',
      'border:none;border-top:1px solid #e5e7eb;margin:24px 0',
      'margin:0 auto;max-width:calc(100% - 32px);padding:-.5em +2.25rem',
      'color:rgba(0,0,0,.5);background:linear-gradient(90deg,#fff,#000 50%)',
      'mso-line-height-rule:exactly;-webkit-text-size-adjust:100%',
      'display:block!important',
    ]) {
      assert.equal(
        compileStyle(style),
        `<p style="${style.replaceAll('"', '&quot;')}">x</p>`,
        style,
      );
    }
    assert.equal(
      compileStyle(' COLOR : Red ;; margin: 0 ; '),
      '<p style="color:Red;margin:0">x</p>',
    );
    assert.equal(compileStyle(''), '<p style="">x</p>');
  });

  it('writes a CSS URL absolute and unquoted', () => {
    assert.equal(
      compileStyle('background: URL( "/a (1).png" ) no-repeat'),
      '<p style="background:url(https://portal.test/a%20%281%29.png) no-repeat">x</p>',
    );
    assert.equal(
      compileStyle('background-image:url(/a.png)'),
      '<p style="background-image:url(https://portal.test/a.png)">x</p>',
    );
  });

  it('refuses every property, function and construct that is not listed', () => {
    for (const [style, construct] of [
      ['behavior:url(/a)', "unsupported CSS property 'behavior'"],
      ['-moz-binding:url(/a)', "unsupported CSS property '-moz-binding'"],
      ['content:url(/a)', "unsupported CSS property 'content'"],
      ['cursor:url(/a),auto', "unsupported CSS property 'cursor'"],
      ['list-style-image:url(/a)', "unsupported CSS property 'list-style-image'"],
      ['position:fixed', "unsupported CSS property 'position'"],
      ['list-style:url(/a)', "CSS url() in 'list-style'"],
      ['background:image-set("/a" 1x)', "unsupported CSS function 'image-set()'"],
      [
        'background:-webkit-image-set(url(/a) 1x)',
        "unsupported CSS function '-webkit-image-set()'",
      ],
      ['background:linear-gradient(url(/a),red)', "CSS url() in 'background'"],
      ['background:src("/a")', "unsupported CSS function 'src()'"],
      ['width:expression(x)', "unsupported CSS function 'expression()'"],
      ['color:var(--x)', "unsupported CSS function 'var()'"],
      ['background:"/a"', "unsupported CSS value in 'background'"],
      ['background:u\\72l(/a)', "unsupported CSS value in 'background'"],
      ['color:red}p{color:red', "unsupported CSS value in 'color'"],
      ['color:rgb(0,0,0', 'malformed CSS value'],
      ['color:red)', 'malformed CSS value'],
      ['background:url(/a b)', 'malformed CSS url()'],
      ['background:url()', 'malformed CSS url()'],
      ['color:red/**/', 'CSS comment'],
      ['@import "/a"', 'malformed CSS declaration'],
      ['--x:red', 'malformed CSS declaration'],
      ['color', 'malformed CSS declaration'],
      ['color:{{recipient_name}}', 'placeholder in CSS'],
    ] as const) {
      assert.equal(refusal(`<p style='${style}'>x</p>`), construct, style);
    }
    assert.equal(
      refusal(`<p style='background:url("https://elsewhere.test/a")'>x</p>`),
      "host 'elsewhere.test' in CSS url()",
    );
  });
});
