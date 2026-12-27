// Node 24 的 `node --test <path>` 把位置参数当 glob，传入目录时会把目录本身当文件执行。
// 这个入口把 tests/ 下的测试文件全部 import 进来，让 `node --test tests/` 也能跑绿；
// 直接跑 `node --test "tests/*.test.ts"` 时入口不会被默认匹配规则选中，不会重复执行。
import "./glossary.test.ts";
import "./upstream.test.ts";
import "./state.test.ts";
import "./server.test.ts";
import "./settings-bridge.test.ts";
import "./server-pipeline.test.ts";
import "./main.test.ts";
import "./heard-fix.test.ts";
import "./candidates.test.ts";
import "./suggest.test.ts";
