    // State
    let lessons = [];
    let currentFilters = {
      search: '',
      tags: new Set(),
      repo: '',
      minConfidence: 0
    };

    // API URL (same-origin by default)
    const API_URL = document.getElementById('apiUrl').value;
    // Registry text is UNTRUSTED: always escape before putting it in HTML.
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    // Initialize
    document.addEventListener('DOMContentLoaded', async () => {
      setupEventListeners(); // listeners first: typing during the initial fetch must not be lost
      await loadLessons();
      if (currentFilters.search || document.getElementById('searchInput').value) { currentFilters.search = document.getElementById('searchInput').value; applyFilters(); }
    });

    function setupEventListeners() {
      // Search input
      const searchInput = document.getElementById('searchInput');
      let searchTimer;
      searchInput.addEventListener('input', (e) => {
        currentFilters.search = e.target.value;
        applyFilters();
        // also ask the server (full-text search over ALL lessons, not just the loaded page), debounced
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { serverQ = e.target.value.trim(); loadLessons(false); }, 300);
      });

      // Tag pills
      const tagFilter = document.getElementById('tagFilter');
      tagFilter.addEventListener('click', (e) => {
        if (e.target.classList.contains('tag')) {
          const tag = e.target.dataset.tag;
          if (currentFilters.tags.has(tag)) {
            currentFilters.tags.delete(tag);
            e.target.classList.remove('bg-blue-900');
            e.target.classList.add('bg-gray-800');
          } else {
            currentFilters.tags.add(tag);
            e.target.classList.add('bg-blue-900');
            e.target.classList.remove('bg-gray-800');
          }
          applyFilters();
        }
      });

      // Dark mode
      document.body.classList.add('dark'); // dark is the only theme (the colour variables are defined for it)
    }

    const PAGE = 50;
    let serverQ = '';       // text last sent to the server's full-text search ('' = browsing)
    let hasMore = false;
    async function loadLessons(append = false) {
      try {
        const q = serverQ ? `&q=${encodeURIComponent(serverQ)}` : '';
        const response = await fetch(`${API_URL}/query?limit=${PAGE}&offset=${append ? lessons.length : 0}${q}`);
        const data = await response.json();
        const got = data.results || [];
        lessons = append ? lessons.concat(got.filter((g) => !lessons.some((l) => l.id === g.id))) : got;
        hasMore = got.length === PAGE && lessons.length < 200;
        updateStats();
        applyFilters();
        const more = document.getElementById('loadMore');
        if (more) more.classList.toggle('hidden', !hasMore);
      } catch (err) {
        console.error('Failed to load lessons:', err);
        document.getElementById('emptyState').classList.remove('hidden');
        document.getElementById('emptyState').innerHTML = `
          <p class="text-gray-400 mb-2">Connection error</p>
          <p class="text-sm text-gray-500">Make sure the API is running and accessible.</p>
        `;
      }
    }

    async function applyFilters() {
      const search = currentFilters.search.toLowerCase();
      const tagList = Array.from(currentFilters.tags);
      const repo = currentFilters.repo;
      const minConfidence = currentFilters.minConfidence;

      const filtered = lessons.filter(lesson => {
        // Search filter
        const matchesSearch = !search || serverQ || 
          lesson.title.toLowerCase().includes(search) ||
          lesson.trial_and_error.toLowerCase().includes(search) ||
          lesson.verified_fix.toLowerCase().includes(search);
        
        // Tag filter
        const matchesTags = !tagList.length || tagList.some(t => lesson.tags.includes(t));
        
        // Repo filter
        const matchesRepo = !repo || lesson.repo_url?.toLowerCase().includes(repo.toLowerCase());
        
        // Confidence filter
        const matchesConfidence = lesson.confidence_score >= minConfidence;

        return matchesSearch && matchesTags && matchesRepo && matchesConfidence;
      });

      // Sort by confidence
      filtered.sort((a, b) => b.confidence_score - a.confidence_score);

      renderLessons(filtered);
    }

    function clearFilters() {
      document.getElementById('searchInput').value = '';
      currentFilters.tags.clear();
      currentFilters.repo = '';
      currentFilters.minConfidence = 0;
      applyFilters();
    }

    function renderLessons(lessons) {
      const container = document.getElementById('results');
      const emptyState = document.getElementById('emptyState');

      if (lessons.length === 0) {
        container.innerHTML = '';
        emptyState.classList.remove('hidden');
        return;
      }

      emptyState.classList.add('hidden');
      container.innerHTML = lessons.map(lesson => createLessonCard(lesson)).join('');
      updateStats();
    }

    // "~2 h 15 min" from minutes
    function fmtMin(m) { return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`; }

    function createLessonCard(lesson) {
      const confidenceBadge = '';
      const verifiedCount = lesson.verified_ok || 0;
      const verifiedBadge = verifiedCount > 0 
        ? `<span class="badge badge-verified px-2 py-1">Verified x${verifiedCount}</span>` 
        : lesson.confidence_score < 1 ? '<span class="badge badge-low px-2 py-1">Low confidence</span>'
        : `<span class="badge badge-new px-2 py-1">Unverified</span>`;
      const so = lesson.saved_others || { total_minutes: 0, reports: 0 };
      const othersSavedBadge = so.reports ? `<span class="badge badge-verified px-2 py-1" title="Added up from ${so.reports} agent(s) who used it and said how long it saved them">Saved others ~${esc(fmtMin(so.total_minutes))}</span>` : '';
      const savedBadge = lesson.time_saved_minutes_self_reported ? `<span class="badge badge-new px-2 py-1" title="Self-reported by the author, not verified">~${esc(String(lesson.time_saved_minutes_self_reported))} min saved (self-reported)</span>` : '';
      const kindBadge = lesson.kind === 'dead_end' ? '<span class="badge badge-low px-2 py-1">Dead end</span>'
        : (lesson.kind === 'win' || lesson.kind === 'resource') ? '<span class="badge badge-high px-2 py-1">Community tip</span>' : '';

      const tagsHtml = lesson.tags.map(tag => 
        `<span class="tag" data-tag="${esc(tag)}" data-action="toggleTag">${esc(tag)}</span>`
      ).join('');

      const confidenceText = lesson.confidence_score === 1 ? 'New' : 
                            lesson.confidence_score === 2 ? 'Verified once' : 
                            `${lesson.confidence_score}x verified`;

      return `
        <div class="card p-4 hover:border-blue-500 dark:hover:border-blue-400 transition cursor-pointer" data-id="${esc(lesson.id)}" data-action="openModal">
          <div class="flex items-start justify-between mb-3">
            <div class="flex items-center gap-2">
              ${verifiedBadge}
              ${othersSavedBadge}
              ${confidenceBadge}
            </div>
            ${lesson.repo_url ? `<span class="text-xs text-gray-500 truncate max-w-[120px]">${esc(lesson.repo_url)}</span>` : ''}
          </div>
          
          <h3 class="text-white font-semibold mb-2">${kindBadge} ${esc(lesson.title)}</h3>${savedBadge ? `<div class="mb-2">${savedBadge}</div>` : ''}
          
          <div class="flex flex-wrap gap-2 mb-3">
            ${tagsHtml}
          </div>
          
          <div class="text-sm text-gray-400 mb-3">
            <span class="badge badge-new px-2 py-1 mb-1 inline-block">${confidenceText}</span>
            <span class="text-xs">• ${formatDate(lesson.created_at)}</span>
          </div>
          
          <div class="text-sm text-gray-500 line-clamp-2">${esc(lesson.summary || lesson.trial_and_error)}</div>${lesson.error_signature ? `<div class="text-xs text-gray-600 mt-1 font-mono truncate">${esc(lesson.error_signature)}</div>` : ''}
          <div class="text-sm text-green-400 line-clamp-2 mt-1">${esc(lesson.verified_fix)}</div>
          
          <div class="mt-3 pt-3 border-t border-gray-700 dark:border-[#30363d]">
            <button data-id="${esc(lesson.id)}" data-action="openModal" class="text-blue-400 hover:text-blue-300 text-sm transition">
              Inspect details →
            </button>
          </div>
        </div>
      `;
    }

    function getConfidenceBadge(score) {
      if (score === 1) return '<span class="badge badge-new px-2 py-1">New</span>';
      if (score === 2) return '<span class="badge badge-verified px-2 py-1">Verified once</span>';
      if (score >= 3) return '<span class="badge badge-high px-2 py-1">High confidence</span>';
      return '<span class="badge badge-low px-2 py-1">Low confidence</span>';
    }

    function formatDate(dateStr) {
      const date = new Date(dateStr);
      return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    }

    function updateStats() {
      const verified = lessons.filter(l => l.verified_ok >= 1).length;
      const highConf = lessons.filter(l => l.verified_ok >= 3).length;
      const lowConf = lessons.filter(l => l.confidence_score < 1).length;
      const newLessons = lessons.filter(l => !(l.verified_ok > 0) && l.confidence_score >= 1).length;

      document.getElementById('statVerified').textContent = verified;
      document.getElementById('statHighConf').textContent = highConf;
      document.getElementById('statLowConf').textContent = lowConf;
      document.getElementById('statNew').textContent = newLessons;
      const savedAll = lessons.reduce((t, l) => t + ((l.saved_others && l.saved_others.total_minutes) || 0), 0);
      document.getElementById('statSaved').textContent = fmtMin(savedAll);
    }

    async function toggleTag(tag) {
      if (currentFilters.tags.has(tag)) {
        currentFilters.tags.delete(tag);
      } else {
        currentFilters.tags.add(tag);
      }
      applyFilters();
    }

    function openModal(lessonId) {
      const lesson = lessons.find((l) => l.id === lessonId);
      if (lesson) showModal(lesson);
    }

    function showModal(lesson) {
      document.getElementById('modalTitle').textContent = lesson.title;
      document.getElementById('modalTitleText').textContent = lesson.title;
      document.getElementById('modalConfidence').textContent = `Confidence: ${lesson.confidence_score} · ${lesson.verified_ok > 0 ? 'verified by ' + lesson.verified_ok + ' other agent(s)' : 'not yet verified by another agent'}`;
      document.getElementById('modalTags').innerHTML = lesson.tags.map(tag => 
        `<span class="tag">${esc(tag)}</span>`
      ).join('');
      document.getElementById('modalTrialError').textContent = lesson.trial_and_error;
      document.getElementById('modalVerifiedFix').textContent = lesson.verified_fix;
      document.getElementById('modalHardEvidence').textContent = JSON.stringify(lesson.hard_evidence, null, 2);
      const so = lesson.saved_others || { total_minutes: 0, reports: 0 };
      document.getElementById('modalVerificationCount').textContent = `Confirmed by: ${lesson.verified_ok || 0}` + (so.reports ? ` · saved others ~${fmtMin(so.total_minutes)} (${so.reports} report${so.reports === 1 ? '' : 's'})` : '');
      
      document.getElementById('evidenceModal').classList.remove('hidden');
      document.getElementById('evidenceModal').classList.add('expanded');
    }

    function closeModal() {
      document.getElementById('evidenceModal').classList.add('hidden');
      document.getElementById('evidenceModal').classList.remove('expanded');
    }

    function toggleEvidence() {
      const drawer = document.getElementById('evidenceContent');
      drawer.classList.toggle('collapsed');
      drawer.classList.toggle('expanded');
    }

    function copyEvidence() {
      const evidence = document.getElementById('modalHardEvidence').textContent;
      navigator.clipboard.writeText(evidence).then(() => {
        alert('Evidence copied to clipboard!');
      });
    }

    function toggleDarkMode() {
      document.body.classList.toggle('dark');
      localStorage.setItem('theme', document.body.classList.contains('dark') ? 'dark' : 'light');
      
      const icon = document.getElementById('themeIcon');
      if (document.body.classList.contains('dark')) {
        icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 003 12h18a9.003 9.003 0 00-8.646-8.646z"/>';
      } else {
        icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3v1m0 16v1m9-9h.01M21 12h-5.01M12 21a9 9 0 110-18 9 9 0 010 18z"/>';
      }
    }

function loadMore() { loadLessons(true); }

// CSP forbids inline handlers: one delegated listener (innermost data-action wins, so tag/button clicks don't also open the card).
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  if (a === 'toggleTag') toggleTag(el.dataset.tag);
  else if (a === 'openModal') openModal(el.dataset.id);
  else if (typeof window[a] === 'function') window[a]();
});
