/**
 * Session Sidebar - Lists sessions grouped by project, handles switching
 */

export class SessionSidebar {
  constructor(container, onSessionSelect, onSessionDelete) {
    this.container = container;
    this.onSessionSelect = onSessionSelect;
    this.onSessionDelete = onSessionDelete;
    this.deletionRevision = 0;
    this.activeSessionFile = null;
    this.projects = [];
    this.liveFiles = new Set();
    this.lastSessionNames = new Map();
    this.lastUserInputs = new Map();
    this.collapsedProjects = new Set();
    this.searchQuery = '';
    this.sortMode = localStorage.getItem('tau-session-sort') === 'latest' ? 'latest' : 'default';
    this.favourites = JSON.parse(localStorage.getItem('tau-favourites') || '[]');
    this.contextMenu = null;

    // Close context menu on click anywhere
    document.addEventListener('click', () => this.closeContextMenu());
    document.addEventListener('contextmenu', (e) => {
      // Close if right-clicking outside a session item
      if (!e.target.closest('.session-item')) this.closeContextMenu();
    });
  }

  saveFavourites() {
    localStorage.setItem('tau-favourites', JSON.stringify(this.favourites));
  }

  setSortMode(mode) {
    this.sortMode = mode === 'latest' ? 'latest' : 'default';
    localStorage.setItem('tau-session-sort', this.sortMode);
    this.render();
  }

  isFavourite(filePath) {
    return this.favourites.includes(filePath);
  }

  toggleFavourite(filePath) {
    const idx = this.favourites.indexOf(filePath);
    if (idx >= 0) {
      this.favourites.splice(idx, 1);
    } else {
      this.favourites.push(filePath);
    }
    this.saveFavourites();
    this.render();
  }

  async loadSessions() {
    const revision = this.deletionRevision;
    try {
      this.container.innerHTML = Array.from({length: 6}, () =>
        '<div class="session-skeleton"><div class="session-skeleton-title"></div><div class="session-skeleton-meta"></div></div>'
      ).join('');
      const res = await fetch('/api/sessions');
      const data = await res.json();
      if (revision !== this.deletionRevision) return this.loadSessions();
      this.projects = data.projects || [];
      this.lastSessionNames.clear();
      for (const project of this.projects) {
        for (const session of project.sessions) {
          const time = this.lastUserInputs.get(session.filePath);
          if (time !== undefined && time > (session.lastUserInputAt ?? -Infinity)) {
            session.lastUserInputAt = time;
          }
        }
      }
      this.render();
    } catch (error) {
      console.error('[Sidebar] Failed to load sessions:', error);
      this.container.innerHTML = '<div class="session-loading">Failed to load sessions</div>';
    }
  }

  setSearchQuery(query) {
    this.searchQuery = query.toLowerCase().trim();

    // Clear pending full-text search
    if (this._searchTimer) clearTimeout(this._searchTimer);

    if (!this.searchQuery) {
      this._searchResults = null;
      this.applySearch();
      return;
    }

    // Instant: filter titles
    this.applySearch();

    // Debounced: full-text search (300ms)
    if (this.searchQuery.length >= 2) {
      this._searchTimer = setTimeout(() => this.fullTextSearch(this.searchQuery), 300);
    }
  }

  async fullTextSearch(query) {
    // Don't search if query changed since debounce
    if (query !== this.searchQuery) return;

    const revision = this.deletionRevision;
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      if (query !== this.searchQuery) return; // stale
      if (revision !== this.deletionRevision) return this.fullTextSearch(query);

      this._searchResults = data.results || [];
      this.lastSessionNames.clear();
      this.renderSearchResults();
    } catch (err) {
      console.error('[Sidebar] Search failed:', err);
    }
  }

  renderSearchResults() {
    if (!this._searchResults || this._searchResults.length === 0) return;

    // Remove previous search results section
    const existing = this.container.querySelector('.search-results-group');
    if (existing) existing.remove();

    const group = document.createElement('div');
    group.className = 'search-results-group';

    const header = document.createElement('div');
    header.className = 'project-header search-results-header';
    header.innerHTML = `<span>🔍</span> <span>Message matches</span> <span class="project-count">${this._searchResults.length}</span>`;
    group.appendChild(header);

    const sessionsDiv = document.createElement('div');
    sessionsDiv.className = 'project-sessions';

    for (const result of this._searchResults) {
      const item = document.createElement('div');
      item.className = 'session-item search-result-item';
      item.dataset.filePath = result.filePath;
      if (this.liveFiles.has(result.filePath)) item.classList.add('mirror-live');

      if (result.filePath === this.activeSessionFile) {
        item.classList.add('active');
      }

      const title = result.sessionName || result.firstMessage || 'Untitled';
      const snippet = result.matches[0]?.snippet || '';
      const matchCount = result.matches.length;

      item.innerHTML = `
        <div class="session-title-row">
          <div class="session-title" title="${this.escapeHtml(title)}">${this.escapeHtml(title)}</div>
        </div>
        <div class="search-snippet">${this.highlightMatch(snippet, this.searchQuery)}</div>
      `;
      const project = this.projects.find(p => p.sessions.some(s => s.filePath === result.filePath));
      const session = project?.sessions.find(s => s.filePath === result.filePath)
        || { timestamp: result.sessionTimestamp, lastUserInputAt: result.lastUserInputAt };
      const meta = this.buildSessionMeta(session, project || { path: result.project });
      if (matchCount > 1) meta.append(` · ${matchCount} matches`);
      item.appendChild(meta);

      // Find the matching project/session to pass to onSessionSelect
      item.addEventListener('click', () => {
        for (const project of this.projects) {
          const session = project.sessions.find(s => s.filePath === result.filePath);
          if (session) {
            this.onSessionSelect(session, project);
            return;
          }
        }
        // Session not in loaded list (unlikely) — try switching by path
        this.onSessionSelect({ filePath: result.filePath, name: result.sessionName }, { path: result.project });
      });

      sessionsDiv.appendChild(item);
    }

    group.appendChild(sessionsDiv);
    // Insert at top of container
    this.container.insertBefore(group, this.container.firstChild);
  }

  highlightMatch(text, query) {
    if (!query) return this.escapeHtml(text);
    const escaped = this.escapeHtml(text);
    const re = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
    return escaped.replace(re, '<mark>$1</mark>');
  }

  applySearch() {
    if (!this.searchQuery) {
      this.container.querySelectorAll('.session-item').forEach(el => el.classList.remove('hidden'));
      this.container.querySelectorAll('.project-group').forEach(el => el.style.display = '');
      const favSection = this.container.querySelector('.favourites-group');
      if (favSection) favSection.style.display = '';
      // Remove full-text results
      const searchGroup = this.container.querySelector('.search-results-group');
      if (searchGroup) searchGroup.remove();
      return;
    }

    // Search favourites section
    const favSection = this.container.querySelector('.favourites-group');
    if (favSection) {
      let hasVisible = false;
      favSection.querySelectorAll('.session-item').forEach(item => {
        const title = (item.querySelector('.session-title')?.textContent || '').toLowerCase();
        const matches = !!item.querySelector('.session-rename-input') || title.includes(this.searchQuery);
        item.classList.toggle('hidden', !matches);
        if (matches) hasVisible = true;
      });
      favSection.style.display = hasVisible ? '' : 'none';
    }

    this.container.querySelectorAll('.project-group').forEach(group => {
      let hasVisible = false;
      group.querySelectorAll('.session-item').forEach(item => {
        const title = (item.querySelector('.session-title')?.textContent || '').toLowerCase();
        const matches = !!item.querySelector('.session-rename-input') || title.includes(this.searchQuery);
        item.classList.toggle('hidden', !matches);
        if (matches) hasVisible = true;
      });
      group.style.display = hasVisible ? '' : 'none';
    });
  }

  setActive(filePath) {
    this.activeSessionFile = filePath;
    this.container.querySelectorAll('.session-item').forEach(el => {
      el.classList.toggle('active', el.dataset.filePath === filePath);
    });
  }

  clearActive() {
    this.activeSessionFile = null;
    this.container.querySelectorAll('.session-item').forEach(el => el.classList.remove('active'));
  }

  setLive(filePath, live) {
    if (!filePath || this.liveFiles.has(filePath) === live) return;
    if (live) this.liveFiles.add(filePath);
    else this.liveFiles.delete(filePath);
    this.container.querySelectorAll(`.session-item[data-file-path="${CSS.escape(filePath)}"]`)
      .forEach(item => item.classList.toggle('mirror-live', live));
  }

  updateSessionName(filePath, name) {
    if (!filePath || (this.lastSessionNames.has(filePath) && this.lastSessionNames.get(filePath) === name)) return;
    let firstMessage = '';
    let changed = false;
    for (const project of this.projects) {
      for (const session of project.sessions) {
        if (session.filePath !== filePath) continue;
        this.lastSessionNames.set(filePath, name);
        changed ||= session.name !== name;
        session.name = name;
        firstMessage = session.firstMessage || '';
      }
    }
    for (const result of this._searchResults || []) {
      if (result.filePath !== filePath) continue;
      this.lastSessionNames.set(filePath, name);
      changed ||= result.sessionName !== name;
      result.sessionName = name;
      firstMessage ||= result.firstMessage || '';
    }
    if (!changed) return;
    const title = name || firstMessage || 'Empty session';
    this.container.querySelectorAll('.session-item').forEach(item => {
      if (item.dataset.filePath !== filePath) return;
      const titleEl = item.querySelector('.session-title');
      if (titleEl) titleEl.textContent = titleEl.title = title;
    });
    this.applySearch();
  }

  updateLastUserInput(filePath, timestamp, entryTimestamp) {
    const time = [timestamp, entryTimestamp].map(value =>
      typeof value === 'number' ? new Date(value).getTime()
        : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN
    ).find(Number.isFinite);
    if (!filePath || time === undefined) return;
    const sessions = this.projects.flatMap(project => project.sessions);
    const matches = [...sessions, ...(this._searchResults || [])]
      .filter(session => session.filePath === filePath);
    const latest = Math.max(time, this.lastUserInputs.get(filePath) ?? -Infinity,
      ...matches.map(session => session.lastUserInputAt ?? -Infinity));
    this.lastUserInputs.set(filePath, latest);
    if (matches.every(session => session.lastUserInputAt === latest)) return;
    for (const session of matches) session.lastUserInputAt = latest;
    if (this.sortMode !== 'latest') return;

    this.container.querySelectorAll('.session-item').forEach(item => {
      if (item.dataset.filePath === filePath) {
        item.querySelector('.session-meta > span').textContent = this.formatTime(latest);
      }
    });
    const group = this.container.querySelector('.latest-sessions');
    if (!group) return;
    const rows = new Map([...group.children].map(item => [item.dataset.filePath, item]));
    sessions.sort((a, b) => this.latestTimestamp(b) - this.latestTimestamp(a));
    let next = null;
    for (const session of sessions.reverse()) {
      const item = rows.get(session.filePath);
      // Leave a focused rename editor attached; move its siblings around it.
      if (item.nextElementSibling !== next && !item.contains(document.activeElement)) {
        group.insertBefore(item, next);
      }
      next = item;
    }
  }

  // ═══════════════════════════════════════
  // Context Menu
  // ═══════════════════════════════════════

  showContextMenu(e, session, project, itemEl) {
    e.preventDefault();
    this.closeContextMenu();

    const isFav = this.isFavourite(session.filePath);
    const menu = document.createElement('div');
    menu.className = 'session-context-menu';

    const items = [
      { icon: isFav ? '★' : '☆', label: isFav ? 'Unfavourite' : 'Favourite', action: () => this.toggleFavourite(session.filePath) },
      { icon: '✎', label: 'Rename', action: () => this.startRename(itemEl) },
      { icon: '📋', label: 'Export HTML', action: () => this.exportSession(session) },
      { icon: '🗑', label: 'Delete', action: () => this.deleteSession(session) },
    ];

    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'context-menu-item';
      row.innerHTML = `<span class="context-menu-icon">${item.icon}</span>${item.label}`;
      row.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.closeContextMenu();
        item.action();
      });
      menu.appendChild(row);
    }

    // Position
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    let x = e.clientX;
    let y = e.clientY;
    if (x + rect.width > window.innerWidth) x = window.innerWidth - rect.width - 8;
    if (y + rect.height > window.innerHeight) y = window.innerHeight - rect.height - 8;
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;

    this.contextMenu = menu;
  }

  closeContextMenu() {
    if (this.contextMenu) {
      this.contextMenu.remove();
      this.contextMenu = null;
    }
  }

  startRename(itemEl) {
    const titleEl = itemEl.querySelector('.session-title');
    if (!titleEl) return;
    const currentName = titleEl.textContent;

    const input = document.createElement('input');
    input.className = 'session-rename-input';
    input.value = currentName;
    titleEl.replaceWith(input);
    input.focus();
    input.select();

    const commit = async () => {
      const newName = input.value.trim();
      if (newName && newName !== currentName) {
        try {
          await fetch('/api/rpc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'set_session_name', name: newName }),
          });
        } catch { /* silent */ }
      }
      const newTitle = document.createElement('div');
      newTitle.className = 'session-title';
      newTitle.title = newName || currentName;
      newTitle.textContent = newName || currentName;
      input.replaceWith(newTitle);
    };

    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (ke) => {
      if (ke.key === 'Enter') { ke.preventDefault(); input.blur(); }
      if (ke.key === 'Escape') { input.value = currentName; input.blur(); }
    });
  }

  removeSession(filePath) {
    this.deletionRevision++;
    this.closeContextMenu();
    this.lastSessionNames.delete(filePath);
    this.lastUserInputs.delete(filePath);
    if (this.activeSessionFile === filePath) this.clearActive();
    const keep = session => session.filePath !== filePath;
    for (const project of this.projects) project.sessions = project.sessions.filter(keep);
    this.projects = this.projects.filter(project => project.sessions.length);
    if (this._searchResults) this._searchResults = this._searchResults.filter(keep);
    this.favourites = JSON.parse(localStorage.getItem('tau-favourites') || '[]');
    if (this.isFavourite(filePath)) {
      this.favourites = this.favourites.filter(file => file !== filePath);
      this.saveFavourites();
    }
    this.render();
  }

  async deleteSession(session) {
    if (!confirm(`Delete "${session.name || session.firstMessage || 'this session'}"?`)) return;
    try {
      const res = await fetch('/api/sessions/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: session.filePath }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || `Session deletion failed (${res.status})`);
      }
      if (this.onSessionDelete) this.onSessionDelete(session.filePath);
      else this.removeSession(session.filePath);
    } catch (e) {
      window.alert(`Could not delete session. ${e.message}`);
    }
  }

  async exportSession(session) {
    try {
      const data = await (await fetch('/api/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'export_html' }),
      })).json();
      if (data?.success && data.data?.path) {
        window.open(`/api/sessions/${encodeURIComponent(data.data.path)}`);
      }
    } catch { /* silent */ }
  }

  // ═══════════════════════════════════════
  // Render
  // ═══════════════════════════════════════

  latestTimestamp(session) {
    return session.lastUserInputAt ?? new Date(session.timestamp).getTime();
  }

  buildSessionMeta(session, project) {
    const meta = document.createElement('div');
    meta.className = 'session-meta';
    const time = document.createElement('span');
    time.textContent = this.formatTime(this.sortMode === 'latest' ? this.latestTimestamp(session) : session.timestamp);
    meta.appendChild(time);
    if (this.sortMode === 'latest') {
      meta.classList.add('session-meta-latest');
      const workspace = document.createElement('span');
      workspace.className = 'session-workspace';
      workspace.title = project.path;
      workspace.textContent = project.path.split(/[/\\]/).filter(Boolean).pop() || project.path;
      meta.append(' · ', workspace);
    }
    return meta;
  }

  buildSessionItem(session, project) {
    const item = document.createElement('div');
    item.className = 'session-item';
    item.dataset.filePath = session.filePath;
    if (this.liveFiles.has(session.filePath)) item.classList.add('mirror-live');

    if (session.filePath === this.activeSessionFile) {
      item.classList.add('active');
    }

    const title = session.name || session.firstMessage || 'Empty session';
    const tmuxTag = session.tmux ? '<span class="session-tag tmux-tag">tmux</span>' : '';
    const favIcon = this.isFavourite(session.filePath) ? '<span class="session-fav-icon">★</span>' : '';

    item.innerHTML = `
      <div class="session-title-row">
        ${favIcon}
        <div class="session-title" title="${this.escapeHtml(title)}">${this.escapeHtml(title)}</div>
        ${tmuxTag}
      </div>
    `;
    item.appendChild(this.buildSessionMeta(session, project));

    item.addEventListener('click', () => this.onSessionSelect(session, project));
    item.addEventListener('contextmenu', (e) => this.showContextMenu(e, session, project, item));

    return item;
  }

  render() {
    if (this.projects.length === 0) {
      this.container.innerHTML = '<div class="session-loading">No sessions found</div>';
      return;
    }

    this.container.innerHTML = '';

    if (this.sortMode === 'latest') {
      const group = document.createElement('div');
      group.className = 'project-group latest-sessions';
      const sessions = this.projects.flatMap(project =>
        project.sessions.map(session => ({ session, project })));
      sessions.sort((a, b) => this.latestTimestamp(b.session) - this.latestTimestamp(a.session));
      for (const { session, project } of sessions) {
        group.appendChild(this.buildSessionItem(session, project));
      }
      this.container.appendChild(group);
      if (this.searchQuery) {
        this.applySearch();
        this.renderSearchResults();
      }
      return;
    }

    // Favourites section — collect from all projects
    const favSessions = [];
    for (const project of this.projects) {
      for (const session of project.sessions) {
        if (this.isFavourite(session.filePath)) {
          favSessions.push({ session, project });
        }
      }
    }

    if (favSessions.length > 0) {
      const favGroup = document.createElement('div');
      favGroup.className = 'favourites-group';

      const header = document.createElement('div');
      header.className = 'project-header favourites-header';
      header.innerHTML = `<span class="fav-star">★</span> <span>Favourites</span> <span class="project-count">${favSessions.length}</span>`;
      favGroup.appendChild(header);

      const sessionsDiv = document.createElement('div');
      sessionsDiv.className = 'project-sessions';
      for (const { session, project } of favSessions) {
        sessionsDiv.appendChild(this.buildSessionItem(session, project));
      }
      favGroup.appendChild(sessionsDiv);
      this.container.appendChild(favGroup);
    }

    // Regular project groups
    for (const project of this.projects) {
      const group = document.createElement('div');
      group.className = 'project-group';
      const isCollapsed = this.collapsedProjects.has(project.dirName);

      const header = document.createElement('div');
      header.className = `project-header${isCollapsed ? ' collapsed' : ''}`;

      const pathParts = project.path.split(/[/\\]/).filter(Boolean);
      const shortPath = pathParts.length > 0 ? pathParts[pathParts.length - 1] : project.path;

      header.innerHTML = `
        <span class="chevron">▼</span>
        <span title="${this.escapeHtml(project.path)}">${this.escapeHtml(shortPath)}</span>
        <span class="project-count">${project.sessions.length}</span>
      `;

      header.addEventListener('click', () => {
        if (this.collapsedProjects.has(project.dirName)) {
          this.collapsedProjects.delete(project.dirName);
        } else {
          this.collapsedProjects.add(project.dirName);
        }
        header.classList.toggle('collapsed');
        sessionsDiv.classList.toggle('collapsed');
      });

      group.appendChild(header);

      const sessionsDiv = document.createElement('div');
      sessionsDiv.className = `project-sessions${isCollapsed ? ' collapsed' : ''}`;

      for (const session of project.sessions) {
        sessionsDiv.appendChild(this.buildSessionItem(session, project));
      }

      group.appendChild(sessionsDiv);
      this.container.appendChild(group);
    }

    if (this.searchQuery) {
      this.applySearch();
      this.renderSearchResults();
    }
  }

  formatTime(isoTimestamp) {
    try {
      const date = new Date(isoTimestamp);
      const now = new Date();
      const diffMs = now.getTime() - date.getTime();
      const diffMins = Math.floor(diffMs / 60000);
      const diffHours = Math.floor(diffMs / 3600000);
      const days = Math.floor(diffMs / 86400000);

      if (diffMins < 1) return 'Just now';
      if (diffMins < 60) return `${diffMins}m ago`;
      if (diffHours < 24) return `${diffHours}h ago`;
      if (days === 1) return 'Yesterday';
      if (days < 7) return date.toLocaleDateString([], { weekday: 'long' });
      return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    } catch {
      return '';
    }
  }

  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }
}
