# 4. No vector database and no `chrome.debugger` in v1

v1 operates strictly on the live DOM of the active tab and stores structured task/step/eval logs in Postgres; there is no retrieval or memory corpus to embed, so we omit a vector database in v1 (reserving **Qdrant** if v2+ ever adds saved-walkthrough or RAG memory — never LanceDB). We also exclude `chrome.debugger` from v1 to keep permissions minimal, avoid Chrome's "started debugging this browser" banner, and rely on `ask_user` whenever a site rejects standard DOM events.
