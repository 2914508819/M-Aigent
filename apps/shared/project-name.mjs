const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** Pure, portable project-name validation shared by the UI and directory adapter. */
export function projectFolder(name) {
  const normalized = name.normalize('NFKC').trim();
  if (!normalized || normalized.length > 48) throw new Error('项目名称请填写 1–48 个字符。');
  if (/[/\\\u0000-\u001f<>:"|?*]/.test(normalized))
    throw new Error('名称请避开斜杠及 <> : " | ? * 等路径字符。');
  if (normalized === '.' || normalized === '..' || /[. ]$/.test(normalized))
    throw new Error('名称请不要以句点或空格结尾。');
  if (RESERVED.test(normalized)) throw new Error('这是系统保留的目录名，请换一个名称。');
  return normalized.replace(/\s+/g, '-');
}
