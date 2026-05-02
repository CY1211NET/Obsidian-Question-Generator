# Obsidian Question Generator (本地题库 + AI 自动出题 + 循环复习)

这是一个 Obsidian 插件：  
- 从你的文章（当前笔记）用 AI 自动生成题目（支持单选/多选）  
- 也支持 **从 JSON 批量导入题目**（你自己维护的题库也能用）  
- 题目统一保存到 Vault 内的独立题库目录（默认 `QuestionBank/`），不与文章混合  
- 内置复习（SRS）：`Again / Hard / Good / Easy`，多选支持**部分得分**并自动给出建议档位，点击 `Next(建议)` 直接进入下一题  
- 复习筛选按**分类(category)+标签(tags)**，并记住上次筛选（默认 `dueOnly=true`）

> 本插件适配 **OpenAI 兼容 API**：既可连接云端，也可连接你本机的 OpenAI-compatible 服务（例如 LM Studio / vLLM / llama.cpp server 等）。

---

## 功能概览

### 1) AI 自动出题（从当前文章生成）
- 读取当前笔记 Markdown
- 分类规则：**frontmatter 优先**，否则按文章路径推断
- tags：合并文章 tags + 题型/来源标签
- 生成题目并写入题库：`QuestionBank/<category>/<source>.questions.md`

### 2) 导入题目（JSON）
- 读取你提供的 `questions.json`
- 校验并标准化题目结构
- 按 `category` 写入题库并更新索引

### 3) 本地循环复习（SRS）
- 按 `category/tags/type` 筛选到期题
- 多选题用 F1-score 做部分得分（同时惩罚漏选与错选）
- 自动推荐档位（Again/Hard/Good/Easy），点 `Next(推荐)` 直接更新复习进度并下一题
- 记住上次筛选条件

---

## 目录结构（仓库内）

```/dev/null/tree.txt#L1-50
obsidian-question-generator/
  src/
    bank/        # 题库存储与题块编解码
    import/      # JSON 导入
    index/       # 索引构建/增量更新
    providers/   # OpenAI 兼容 API Provider（云端/本地）
    review/      # 复习 UI + SRS + 评分
    types/       # 类型定义
    utils/       # 通用工具
  resources/
  scripts/
```

---

## 安装（开发版 / 手动安装）

> 目前 README 提供“开发版安装”流程。若你要发布到 Obsidian Community Plugins，需要额外的打包、版本与发布流程。

### 前置条件
- Node.js LTS（建议 18+ 或 20+）
- Obsidian 桌面端
- 你有一个 Vault

### 构建并安装到你的 Vault
1. 克隆/复制本项目到本地
2. 在插件目录执行依赖安装与构建（命令以项目最终脚本为准）：
   - `npm install`
   - `npm run build`
3. 将构建产物放到你的 Vault 插件目录：
   - `<YourVault>/.obsidian/plugins/obsidian-question-generator/`
4. 重启 Obsidian，并在 `Settings -> Community plugins` 启用插件

> 如果你正在开发调试，常见是 `npm run dev` 进行 watch 构建，然后在 Obsidian 里 reload 插件或重启。

---

## 配置（Settings）

启用插件后，在插件设置页配置：

### 题库路径
- `Question bank root`：默认 `QuestionBank`
  - 插件会在 Vault 内创建/使用该目录，并按 category 建子目录

### 分类推断
- `Notes root for category`：可选
  - 例如你的文章都在 `Notes/` 下，则填 `Notes`
  - 路径推断 category 时会把 `Notes/` 前缀裁剪掉

### Provider（OpenAI 兼容）
可配置两个 profile，并选择当前生效的一个：

- Cloud（云端）
  - `Base URL`：例如 `https://api.openai.com/v1` 或其它兼容服务
  - `API Key`
  - `Model`
- Local（本地 OpenAI-compatible）
  - `Base URL`：例如 `http://localhost:1234/v1`
  - `API Key`：若本地服务不需要，可留空
  - `Model`

### 生成参数（建议先用默认）
- 题目数量、选项数、多选正确项数量范围、temperature 等

### 复习参数（默认）
- `dueOnly = true`
- `limit = 30`
- 自动建议档位阈值（Again/Hard/Good/Easy）

---

## 使用方法

### A) 从当前文章 AI 生成题目
1. 打开一篇笔记（文章）
2. 命令面板运行：`Generate Questions from current note (AI)`
3. 插件会在 Vault 的 `QuestionBank/` 下生成对应题库文件，并更新索引

> category 来源：
> - 优先取文章 frontmatter `category`
> - 否则按文章路径推断（可裁剪 `notesRootForCategory`）

### B) JSON 导入题目
1. 准备一个 `questions.json`
2. 命令面板运行：`Import Questions from JSON`
3. 选择文件后导入，题目会写入 `QuestionBank/<category>/...` 并更新索引

### C) 开始复习
1. 命令面板运行：`Start Review Session`
2. 默认加载你上次的筛选条件（dueOnly 默认 true）
3. 答题后点击 `Submit` 查看结果与建议档位
4. 直接点 `Next(建议)` 进入下一题（也可以先手动改档位）

---

## JSON 导入格式（示例）

以下是一个最小可用的 `questions.json` 示例（数组）：

```/dev/null/questions.json#L1-40
[
  {
    "type": "mcq",
    "stem": "以下哪些属于 Java 线程池的核心参数？（多选）",
    "choices": [
      "corePoolSize",
      "maximumPoolSize",
      "keepAliveTime",
      "threadFactory",
      "heapSize"
    ],
    "correctChoiceIdx": [0, 1, 2, 3],
    "explanation": "线程池核心参数包含 core/max/keepAlive、线程工厂等；heapSize 不属于线程池参数。",
    "category": "Java/Concurrency",
    "tags": ["java", "concurrency", "threadpool", "mcq"]
  }
]
```

字段说明（MCQ）：
- `type`: `"mcq"`
- `stem`: 题干
- `choices`: 选项数组
- `correctChoiceIdx`: 正确选项索引（数组；单选也用数组，如 `[2]`）
- `explanation`: 解析（可选但推荐）
- `category`: 分类（可选；缺省时会归到 `Uncategorized`，或可由 source 推断）
- `tags`: 标签数组（可选）

> 若你还想在导入题中保留来源文章，请加 `source`：
> `source: { filePath, heading, quote }`

---

## 题库文件格式（插件写入）

题库文件位于：
- `QuestionBank/<category>/<source>.questions.md`

每题会包含一段机器可读的 JSON 注释块（索引与复习以此为准），并渲染可读内容。

---

## 隐私与安全

- 使用云端 Provider 时，你的文章内容会发送到你配置的 API 服务端。
- 使用本地 OpenAI-compatible 服务时，内容会留在本机（取决于你的本地模型服务实现）。

**不要**把 API Key 写入会被同步/公开的仓库或笔记内容中。

---

## 常见问题（FAQ）

### 1) 本地模型怎么接？
只要你的本地服务提供 OpenAI 兼容接口（例如 `POST /v1/chat/completions` 或类似），把 `Base URL` 与 `Model` 配好即可。

### 2) 我手动修改了题库 md，复习/筛选没更新？
运行命令：`Rebuild Question Index` 重新扫描 `QuestionBank/` 并重建索引。

---

## 路线图（可选）

- 支持更多题型：填空、简答、判断
- Dashboard：按分类/标签统计、薄弱项分析
- 导入更多格式（CSV、Anki 导出等）
- 更先进的 SRS（如 FSRS）

---