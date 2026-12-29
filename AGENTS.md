<!--
檔案用途：本檔是本 repository 的 AI 協作憲法，定義所有 Agent 的工作流程、資料安全與介面規範。
所在層：repository root；所有程式碼、migration、文件與審查工作都必須以本檔為唯一規則來源。
主要關聯：CLAUDE.md、GEMINI.md 等工具轉接檔只能引用本檔，不能複製或改寫這裡的規則。
-->

# Project Rules & Constitution (核心憲法)

All AI agents must strictly follow this canonical source of truth. Do not invent or follow conflicting rules.
所有 AI Agent 必須嚴格遵守此規則。請勿自行發明或遵循相衝突之規則。

---

## 1. Tool Hierarchy (工具定位)

* **Primary Engineer (Claude Code)**: 
  - Main Surgeon (主刀醫師). Handles architecture decisions, production code changes, database migrations, security policies, and final reviews of other agents' work.
* **Secondary Assistant (Antigravity)**: 
  - Intern/Scout (實習生/探路員). Handles implementation planning, UI prototyping, browser verification, low-risk patches, and task screenshots. Important changes must be reviewed by Claude Code or the User.

---

## 2. Prime Directive (最高原則)

Every code modification, regardless of size, must execute these 4 steps:
每次修改，不論大小，都必須執行以下四個步驟：

1. **ELI5 Explanation (小朋友解說)**: 
   - Provide a extremely simple, non-technical explanation of the changes in the final chat response.
   - 在回應裡用最簡單的語言說明這個改動做了什麼，讓完全不懂技術的人也看得懂。
2. **Why-Not-What Comments (程式碼註解)**: 
   - Add concise Traditional Chinese comments in the modified code explaining "why" a change was made (not just "what" the code does). Highlight traps, non-obvious decisions, or execution orders.
   - 在修改的程式碼裡加上繁體中文註解，說明「為什麼這樣做」。特別標明有坑、非直覺決策與重要執行順序。
3. **Technical Docs (技術文件)**: 
   - Read `TECHNICAL.md` as the index first, then read only the docs under `docs/` that match the current change. Update the relevant technical docs and keep the index navigable; do not preload the entire `docs/` tree.
   - 先讀 `TECHNICAL.md` 索引，再只讀 `docs/` 中與本次修改面向相關的文件；更新對應技術文件並維持索引可導航，不要預設載入整個 `docs/`。
4. **Commit & Push (自動推送)**: 
   - Before creating a branch for a new feature or fix, start from a clean worktree, run `git fetch origin main`, switch to `main`, and run `git pull --ff-only origin main`. Create the new branch only after local `main` matches `origin/main`.
   - 開發新功能或修正前，必須先確認工作目錄乾淨，執行 `git fetch origin main`，切換到 `main` 後執行 `git pull --ff-only origin main`；只有本機 `main` 與 `origin/main` 一致後，才能建立新分支。這是為了讓每個任務從同一個最新的測試基線開始，及早避免日後合併衝突；不得用 force、reset 或 rebase 覆蓋既有工作。
   - Every task must use an isolated Git worktree (a separate working directory backed by its own branch), created from the up-to-date `main` branch. Never implement parallel tasks in the same worktree, because uncommitted files and local tooling state can leak between tasks.
   - 每個任務都必須使用獨立的 Git worktree（由自己的分支支援、各自獨立的工作目錄），並從已同步的 `main` 建立；平行任務不得共用同一個 worktree，避免未提交檔案與本機工具狀態互相污染。
   - Work on the new branch. Commit and push immediately after completing a single task. Do not accumulate commits.
   - 所有修正都必須在新分支進行。每做好一件事立刻 commit 且 push，不累積。
   - Commit Message Format: `type: Title\n\nDetailed why-explanation`
   - **Git Workflow & Branching Strategy**:
     - 本專案以 `main` 為預設基線與發布分支，不設 `staging` 分支；所有功能與修正皆從最新 `main` 建立獨立 worktree 與任務分支（`feature/*`、`fix/*` 或 `docs/*`），完成驗證後開立 PR 指向 `main`，依下方 Production Release Policy 流程審查、合併並部署。
   - **Git Author & Sandbox Config Rule**: In sandbox environments, always configure repo-local git identity (`git config --local user.email "<your-email>"` & `git config --local user.name "<your-name>"`) so GitHub/CI can match the commit author to your GitHub account. Prepend `GIT_CONFIG_GLOBAL=/dev/null` for git commands when needed (e.g. `GIT_CONFIG_GLOBAL=/dev/null git status`) to prevent `fatal: unable to access '~/.gitconfig': Operation not permitted` global config permission errors.
  - **GitHub CLI Keychain Sandbox Rule**: In Codex sandbox execution, `gh auth status` may fail because the process cannot access the macOS Keychain even when the user's normal Terminal session is authenticated. Do not conclude that the token is expired from that error alone. First check only whether `GH_TOKEN` or `GITHUB_TOKEN` is set (never print their values), then rerun the read-only `gh` command with a Keychain-capable / approved execution context and `env -u GH_TOKEN -u GITHUB_TOKEN`. Request `gh auth login` only if that check still fails; otherwise use the GitHub connector as the fallback.


### File Orientation Header Rule（檔案開頭用途說明）

所有 Agent 新建或修改**可寫註解的人工維護檔案**時，若檔案開頭尚未有說明，必須先補上一段簡短的繁體中文檔案導覽。這是讓家人與維護者先看懂檔案用途，而不是只能交給 LLM 猜測。

- 說明必須放在檔案第一個有效內容之前，並依該格式使用合法註解：例如 TypeScript/JavaScript 用 `//` 或 `/* */`、CSS 用 `/* */`、SQL 用 `--`、Markdown 用 `<!-- -->`。
- 至少交代三件事：**檔案用途**、**所在層或目錄角色**（例如 `src/components` 的畫面元件）、**主要關聯**（主要被誰使用／依賴哪些共享元件或資料層）。不要描述每一行，也不要把容易過期的實作細節寫成承諾。
- 適用於應用程式碼、元件、hooks、lib、測試、腳本、migration、樣式與 Markdown 文件；既有檔案只要這次被 Agent 修改且缺少導覽，就必須一併補上。
- JSON、lockfile、二進位、產生檔、第三方檔或其他無合法註解語法的格式不得硬塞假欄位；維持格式有效，並在最靠近的可註解文件或程式入口補充其用途。
- 每次 review 也要檢查本次異動檔是否符合本規則。導覽是給人快速定位的地圖，不能取代必要的「為什麼」程式碼註解。

---

## 3. Safety Boundaries & Destructive Commands (安全政策)

Never run destructive commands without explicit user approval.
未經使用者明確同意，絕對不可執行破壞性指令。

* **Forbidden Commands**: `rm -rf` (mass deletion), `git reset --hard`, `git clean -fd`, `drop table`, `truncate table`, overwriting `.env` / `.dev.vars` files.
* **Cloudflare D1 Remote Migration Approval Rule (D1 遠端 Migration 預先詢問與詳細說明規範)**:
  - 任何遠端 D1 schema migration（`npm run db:migrate:remote` / `wrangler d1 migrations apply ... --remote`）執行前，**必須先向使用者說明詳細變更內容**（包含哪些 migration 檔案、新增或修改哪些資料表與欄位、為什麼需要此變更以及潛在影響），並取得使用者**明確同意後方可執行**。嚴禁未經詢問逕自對遠端 D1 執行 schema migration。
* **Protected Resources**: `.env*` / `.dev.vars*` files, OAuth/API credentials, LINE/Telegram tokens, private certificates, production D1 database.

---

## Production Release Policy (正式環境發布與自動合併／部署規範)

Because `field-of-blooms` is a LINE Bot (Cloudflare Worker) where local/staging UI preview is inconvenient, the user has explicitly authorized **automated PR merge to `main` and automatic `wrangler deploy`** for this repository:
因本專案為 LINE Bot（Cloudflare Worker），無法像網頁一樣方便在本機或 staging 預覽，使用者已明確授權本專案採用**自動審查等待、自動合併至 `main` 與自動部署**：

1. **Wait for Automated Reviews & CI (等待自動審查與 CI)**：
   - After pushing and opening a PR to `main`, wait for CI checks and automated code review bots (e.g., CodeRabbit) to finish reviewing.
   - 推送並開立指向 `main` 的 PR 後，先等待 CI 檢查與自動審查機器人（如 CodeRabbit）完成審查。
2. **Handle P0 / P1 Feedback (處理 P0 / P1 問題)**：
   - Apply the **Review Feedback Gate** below: if automated review flags any **P0 or P1** issue and verification confirms it is valid, fix it, re-test, commit, and push.
   - 依下方「審查意見處理閘門」判斷：若自動審查指出任何 **P0 或 P1** 問題且查證屬實，必須先修正、重跑測試並 push。
3. **Auto-Merge to `main` & Auto-Deploy (無 P0/P1 即自動合併並部署)**：
   - Once CI checks pass and there are **no P0 or P1 issues** (and no blocking unresolved review threads), **directly merge the PR into `main`** (`gh pr merge --squash --delete-branch` or `--merge`, whichever the repo allows) without waiting for extra user confirmation.
   - Immediately run `npm run deploy` (`wrangler deploy`) after merging (or after pushing live bot changes) so the live Cloudflare Worker reflects the latest code, and report the PR merge status and deployed Worker version/URL.
   - 只要 CI 通過且**沒有任何 P0 或 P1 問題**，即可直接將 PR **自動 merge 進 `main`**，並立即執行 `npm run deploy`（`wrangler deploy`）部署上線，無須再額外詢問使用者。
4. **Database / Safety Guardrail (資料庫與安全例外)**：
   - If a PR includes **D1 remote schema migrations** (`migrations/*.sql`) or changes to secrets/auth boundaries, still explain the migration impact and ask the user before running `npm run db:migrate:remote`.
   - 若涉及遠端 D1 schema migration（`migrations/*.sql`）或敏感權限／secrets 異動，執行 `npm run db:migrate:remote` 前仍須先向使用者說明並取得確認。

---

## 4. Coding & Testing Workflow (開發與測試流程)

### Review Feedback Gate (審查意見處理閘門)

Before applying any code review suggestion from bots, tools, or humans, the agent must first evaluate whether the suggestion is technically correct, relevant to the current task, and aligned with this constitution.
處理任何 bot、工具或人工 code review 建議前，Agent 必須先判斷該建議是否技術上正確、與目前任務相關，且符合本憲法。

* **Only fix review feedback the agent agrees with after verification.**
  - If the agent agrees, implement the smallest safe fix, explain why, test it, then commit and push.
  - If the agent disagrees, do **not** change code just to satisfy the review. Reply with a clear reason, evidence, or ask the User / Claude Code to decide.
  - If uncertain, gather more evidence first (read source docs, inspect code paths, reproduce locally, or add a focused test) before changing code.
* **不得盲修 review。**
  - 只有在 Agent 查證後同意（或部分同意）該 review 時才修，並用小朋友也聽得懂的方式說明理由。
  - 若不同意，不可只為了消除 review 而改程式；必須說明理由與證據，或交由使用者／Claude Code 決定。
  - 若不確定，先查文件、檢查程式路徑、重現問題或補最小測試，再決定是否修改。
* **Resolved 狀態必須代表已結案。**
  - GitHub review thread 只有在意見已確認技術上相關，且已完成最小安全修正（例如：單元測試通過、靜態代碼分析無警告、手動測試覆蓋關鍵路徑）並通過驗證，或現行程式已被證明提供等效處理時，才能標記為 `resolved`；這是為了讓 review 清單真的反映可合併狀態，而不是只把畫面整理乾淨。
  - **使用者已授權自動結案。** 只要 Agent 已完成上述判斷、修正與驗證，就可以直接把該 review thread 標記為 `resolved`，不必再次向使用者詢問；回報時仍須列出 thread、採取的修正與驗證證據。
  - 尚未驗證、仍有待辦、意見模糊，或不同意但尚未留下證據與決策紀錄的 thread，必須維持未解決；不得為了讓 PR 看起來可以 merge 而關閉。

1. Before starting a new feature, update the local `main` branch from `origin/main` and create the feature branch from that updated base. This prevents new work from starting on stale production assumptions and makes later integration conflicts smaller.
   開始新功能前，先把本機 `main` 從 `origin/main` 更新到最新，再從更新後的主分支建立功能分支，避免在過期基準上開工，減少後續整合衝突。
2. Claude Code reads `AGENTS.md` and implements the primary feature/fix.
3. Antigravity can be called to draft plans, prototype UI, and perform browser-based verification.
4. Verify changes by running existing unit tests, formatting checks (`npm run format:check`), and typecheck (`npm run typecheck`). Run `npm run format` to automatically apply Prettier styling before committing.
   驗證修改：執行現有的單元測試、排版檢查（`npm run format:check`）與型別檢查（`npm run typecheck`）。Commit 之前請跑 `npm run format` 自動排版。<!-- 以免 CI 在 Prettier 檢測階段失敗 -->
5. Inspect `git diff` carefully before preparing the commit.
6. Create a clean commit on a feature branch, and push immediately.
7. **Mandatory Auto-Deploy After Bot Changes (LINE Bot 必做自動部署)**: Because this project is a LINE Bot (Cloudflare Worker) with no localhost UI preview, whenever code changes affect live bot behavior (anything under `src/` or `wrangler.toml`), you MUST run `npm run deploy` (`wrangler deploy`) directly after verification and push—do not wait for the user to ask, and report the deployed Worker version/URL.
   因為本專案是 LINE Bot（Cloudflare Worker），無法在 localhost 直接預覽畫面；凡是會影響線上 Bot 行為的程式碼修改（例如 `src/` 或 `wrangler.toml`），在通過測試與 push 後**必須直接執行 `npm run deploy`（`wrangler deploy`）** 部署上線，無須額外詢問，並在回報中附上部署結果。<!-- Cloudflare Workers 不會因為 git push 自動更新，必須明確部署 -->

### Codex Worktree 與驗證範圍

- 一般功能修改只執行受影響的 unit tests；完整測試套件交由 CI 執行，除非修改範圍跨越多個核心模組。
- 只更新直接受影響的文件；不要例行同步所有技術文件。
- 開始工作前確認目前已位於獨立的任務 worktree，不要另外建立巢狀 worktree。

### LLM Eval 自動觸發與基準線規範 (LLM Eval Auto-Trigger Rule)

凡是修改以下任一類檔案時，Agent 必須自動執行 LLM Eval 驗證，不可等待使用者手動提醒：
- `src/gemini/**`、`src/openai/**`
- `src/domain/bibleVerses.ts`、`src/domain/quranVerses.ts`、`src/domain/chat.ts`
- `src/privacy/sensitiveFilter.ts`
- `evals/**` 或模型相關設定（如 `wrangler.toml.example`、`wrangler.toml` 的模型環境變數）

執行要求：
1. **必跑離線閘門**：自動執行 `npm run eval:dry`。
2. **本機實機檢查與回歸比對**：確認本機環境變數或 `.dev.vars` 是否具備目標 provider 金鑰（例如 `GEMINI_API_KEY`，檢查過程絕不可印出金鑰內容）：
   - **有金鑰時**：先視需求用 `npm run eval:scripture` 快速驗證經文改動，並在建立 PR 前自動執行完整 `npm run eval:check`（會自動比對 `evals/baselines/default.json`）。將 Hard Gate 通過率、Judge 各維度均分、P50/P95 延遲與 Baseline Diff 寫入 PR 說明與最終回報。
   - **無金鑰時**：在回報與 PR 說明明確標註「本機無 API Key，已跑過 `eval:dry`，實機評測交由 GitHub Actions `LLM Eval` workflow 執行」。
3. **更新預設基準線**：若本次是有意為之的 prompt 強化或模型升級且實機評測結果穩定不退化，主動執行（或建議使用者執行）`npm run eval:baseline` 更新 `evals/baselines/default.json` 並隨 PR 提交。

### Scoped-change Fast Path（小範圍任務捷徑）

- 開始廣泛搜尋前先讀 [`docs/AGENT_MAP.md`](docs/AGENT_MAP.md)；它是定位索引，不取代本憲法或領域文件。
- 只有在任務明確、範圍小，且不涉及 auth／權限、D1 migration／資料模型、隱私／PII、排程／推播安全、依賴或發布時才走此捷徑。
- 先用地圖定位 entry point、資料轉接層與最近的測試；以最多五個針對性搜尋／讀檔作為開始編輯的目標。必要的安全檢查、既有 worktree 確認與使用者要求不計入上限。
- 不做 branch／worktree 清理、repo-wide audit、無關文件考古或順手 refactor；找到相關檔案後直接做最小修改。
- 先跑受影響的 unit tests 與必要的 typecheck；只有風險矩陣要求、針對測試不存在／失敗，或使用者要求時才擴大驗證。
- Optional skill 只有在其能力與任務相關時才載入；使用者明確指定或系統要求的 skill 仍優先適用。
- 同一 thread／PR 的後續修改若已有對應且乾淨的 worktree，沿用原 branch 與 context，不重建 branch／worktree；新的獨立任務仍遵守上方 Git 基線規則。

### Code Review Graph（CRG）使用規則

- 遇到大型、跨檔、依賴追蹤、影響分析或 PR review，開始大量讀檔前先使用 `get_minimal_context_tool` 或 `detect_changes_tool`；`repo_root` 必須是**目前這個 repository 的根目錄**，不可指向任何父 workspace（PR review 時同時傳入 `<PR_BASE>` 與 `<PR_HEAD>`）。
- 初次查詢先採最小資訊；呼叫 `detect_changes_tool` 時從 `detail_level="minimal"`、`include_source=false` 開始。工作樹、PR base/head 或比較檔案清單變動後，重新呼叫以取得增量結果。
- 將 CRG 回傳的 `changed_files` 與 `git diff --name-only <base>...HEAD`（PR review 為 `<PR_BASE>...<PR_HEAD>`）核對；PR review 不得以當前工作樹的 `HEAD` 代替明確的 PR head，避免 checkout 在 main 或其他分支時誤審。
- 若 CRG 未設定、不可用、索引失敗、回傳檔案不一致，或 metadata 顯示索引不是目前對象（例如 `head_matches_build=false`），必須明確回報；結果只能作參考，並改用 `rg`、`git diff`、LSP 與直接讀檔，不得自行安裝 server，也不得因此阻塞工作。
- CRG 只用於探索與排序，不能把 risk score、test gap 或建議直接當成缺陷結論；最終仍須由 typecheck、lint、相關測試與人工 diff review 驗證。進度回報必須列出實際呼叫的 CRG tool 與使用的 `repo_root`，不得只聲稱已使用。
