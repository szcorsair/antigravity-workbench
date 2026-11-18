'use strict';

function replaceRequired(source, before, after) {
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + before.length) >= 0) {
    throw new Error(`agy-kit 的设置或发送按钮定位方式已变化：${before}`);
  }
  return source.replace(before, () => after);
}

function localizeRendererSelectors(source) {
  let result = replaceRequired(
    source,
    "b.textContent.trim() === 'General' || b.textContent.trim() === '常规'",
    "['General', '常规', '通用常规', '一般'].includes(b.textContent.trim())",
  );
  result = replaceRequired(
    result,
    'Give Feedback|提供反馈|发送反馈',
    'Give Feedback|提供反馈|发送反馈|提供意見回饋',
  );

  const sendButton = ':is(button[aria-label="Send message"], button[aria-label="发送消息"], button[aria-label="傳送訊息"])';
  result = replaceRequired(result, 'button[aria-label="Send message"]:not(:disabled)', `${sendButton}:not(:disabled)`);
  return replaceRequired(result, "'button[aria-label=\"Send message\"]'", `'${sendButton}'`);
}

module.exports = { localizeRendererSelectors };
