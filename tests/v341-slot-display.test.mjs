import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// 3.4.1: rescue card slot summary must refresh with the home page,
// not bake at page build (card showed pre-pull slot/version while
// the boot log already ran the flipped slot).
test('3.4.1: slot summary refreshes in refreshHome', async () => {
  const main = await readFile(
    new URL('../android/app/src/main/java/com/maigent/host/MainActivity.kt', import.meta.url),
    'utf8',
  );
  assert.match(main, /lateinit var rescueText: TextView/);
  const refresh = main.slice(main.indexOf('private fun refreshHome()'));
  assert.match(refresh, /rescueText\.text =[\s\S]{0,200}SourcePull\.slotSummary\(this\)/);
  // Page build must not bake the summary into a static label.
  const build = main.slice(main.indexOf('版本救援'), main.indexOf('启动日志卡片'));
  assert.doesNotMatch(build, /slotSummary/);
});
