# AGENTS.md

- 回复与汇报一律用简体中文。
- 核对官方实现时，官方源码从只读镜像 `official-desktop/` 或 git 的 `FETCH_HEAD` 读；工作树常落后于官方，不要假设当前检出的代码就是官方版本。
- 不要改动、提交 `upstream.lock.json`、`resources/kernel/`、`official-desktop/`：这三个是另一条内核升级线的改动，混进本任务的改动范围会让人分不清归属。
