(function () {
  'use strict';

  function byId(id) {
    return document.getElementById(id);
  }

  function request(method, url, body, callback) {
    var xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    xhr.setRequestHeader('X-FK115-UI', '1');
    var user = document.body.getAttribute('data-user');
    if (user) xhr.setRequestHeader('X-FK115-User-Id', user);
    if (body) xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.timeout = 30000;
    xhr.onload = function () {
      var data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch (err) {}
      callback(xhr.status, data);
    };
    xhr.onerror = xhr.ontimeout = function () {
      callback(0, null);
    };
    xhr.send(body ? JSON.stringify(body) : null);
    return xhr;
  }

  function login() {
    byId('login-form').onsubmit = function (event) {
      event.preventDefault();
      var submit = byId('login-submit');
      submit.disabled = true;
      byId('login-message').textContent = '';
      request('POST', '/admin/api/auth/login', {
        username: byId('username').value.trim(),
        password: byId('password').value
      }, function (status, data) {
        submit.disabled = false;
        if (status === 200) {
          window.location.replace(document.body.getAttribute('data-redirect'));
        } else {
          byId('login-message').textContent = (data && data.message) || '登录失败，请重试';
        }
      });
    };
  }

  if (document.body.getAttribute('data-mode') === 'login') {
    login();
    return;
  }

  function query(name) {
    var match = new RegExp('[?&]' + name + '=([^&]*)').exec(window.location.search);
    try {
      return match ? decodeURIComponent(match[1].replace(/\+/g, ' ')) : '';
    } catch (err) {
      return '';
    }
  }

  var path = window.location.pathname.replace(/\/$/, '');
  var parts = path.split('/');
  var section = parts[2] || 'home';
  var id = parts[3];
  var continuing = section === 'home' && query('view') === 'continue';
  var search = query('search');
  var page = Math.min(1000000, Math.max(0, (parseInt(query('page'), 10) || 1) - 1));
  var tabs = {
    libraries: '书库',
    collections: '收藏夹',
    readlists: '阅读列表',
    history: '历史',
    series: '作品'
  };
  var title = byId('view-title');
  var grid = byId('grid');
  var pageNumber = byId('page-number');
  var previous = byId('previous');
  var next = byId('next');
  var modal = byId('modal');
  var bookTrigger;
  var pageSize = 0;
  var total = 0;
  var tiles = [];
  var tileWidth;
  var tileHeight;
  var pending;
  var resizeTimer;
  var endpoint;
  var detail;
  var kind;
  var defaultTitle = tabs[section] || '';
  var bookHistory = '/api/v1/books?sort=readDate,desc&read_status=IN_PROGRESS';

  switch (section) {
  case 'home':
    endpoint = continuing ? bookHistory : '/admin/api/bookshelf/series?sort=createdDate,desc';
    kind = continuing ? 'book' : 'series';
    byId('home-views').hidden = false;
    byId(continuing ? 'continuing' : 'recent').setAttribute('aria-current', 'true');
    break;
  case 'libraries':
    endpoint = id ? '/admin/api/bookshelf/series?library_id=' + id : '/api/v1/libraries';
    kind = id ? 'series' : 'library';
    break;
  case 'collections':
    detail = id && '/api/v1/collections/' + id;
    endpoint = id ? detail + '/series' : '/api/v1/collections';
    kind = id ? 'series' : 'collection';
    break;
  case 'readlists':
    detail = id && '/api/v1/readlists/' + id;
    endpoint = id ? detail + '/books' : '/api/v1/readlists';
    kind = id ? 'book' : 'readlist';
    break;
  case 'history':
    endpoint = bookHistory + '&read_status=READ';
    kind = 'book';
    break;
  case 'series':
    detail = '/api/v1/series/' + id;
    endpoint = detail + '/books';
    kind = 'book';
    break;
  }

  var nav = byId('nav-' + section);
  if (nav) nav.setAttribute('aria-current', 'page');
  title.hidden = section === 'home';
  title.textContent = defaultTitle;
  byId('search-input').value = search;
  if (continuing) {
    var view = document.createElement('input');
    view.type = 'hidden';
    view.name = 'view';
    view.value = 'continue';
    byId('search').insertBefore(view, byId('search-input'));
  }

  var standardKey = 'fk115_standard:' + document.body.getAttribute('data-user');
  byId('standard').onclick = function () {
    try {
      sessionStorage.setItem(standardKey, '1');
    } catch (err) {}
  };

  function handleSession(status) {
    if (status === 401) {
      window.location.replace('/login?redirect=' + encodeURIComponent(window.location.pathname + window.location.search));
      return true;
    }
    if (status === 409) {
      window.location.reload();
      return true;
    }
    return false;
  }

  function itemTitle(item) {
    return (item.metadata && item.metadata.title) || item.name || '';
  }

  function libraryTitle(items) {
    for (var i = 0; i < items.length; i++) {
      if (encodeURIComponent(items[i].id) === id) {
        title.textContent = items[i].name;
        return;
      }
    }
  }

  if (section === 'libraries' && id) {
    request('GET', '/api/v1/libraries', null, function (status, data) {
      if (!handleSession(status) && status === 200 && data) libraryTitle(data);
    });
  }
  if (detail) {
    request('GET', detail, null, function (status, item) {
      if (handleSession(status) || status !== 200 || !item) return;
      title.textContent = itemTitle(item);
      if (section === 'series') {
        var meta = byId('series-meta');
        var summary = (item.metadata && item.metadata.summary) || (item.booksMetadata && item.booksMetadata.summary);
        meta.textContent = item.booksCount + ' 卷 · 已读 ' + item.booksReadCount + ' 卷' + (summary ? ' · ' + summary : '');
        meta.title = meta.textContent;
        meta.hidden = false;
        layout();
      }
    });
  }

  function message(text) {
    grid.textContent = '';
    tiles = [];
    var p = document.createElement('p');
    p.setAttribute('role', 'status');
    p.textContent = text;
    grid.appendChild(p);
  }

  function openBook(event) {
    if (window.MangaAlphaAndroid) return;
    event.preventDefault();
    bookTrigger = this;
    byId('reader-link').href = this.getAttribute('href');
    modal.hidden = false;
    byId('cancel').focus();
  }

  function closeModal() {
    modal.hidden = true;
    if (bookTrigger) bookTrigger.focus();
  }

  function tile(item) {
    var link = document.createElement('a');
    var name = itemTitle(item);
    var note = '';
    var itemID = encodeURIComponent(item.id);
    if (kind === 'book') {
      var progress = item.readProgress;
      var resume = (progress && progress.page) || 1;
      var pages = item.media && item.media.pagesCount;
      link.href = '/reader/book/' + itemID + '?page=' + resume;
      link.onclick = openBook;
      note = progress ? (progress.completed ? '已读' : '阅读中 · 第 ' + resume + (pages ? ' / ' + pages : '') + ' 页') : '未读';
      if (section !== 'series' && item.seriesTitle) {
        if (item.seriesTitle !== name) name = item.seriesTitle + ' · ' + name;
        if (section === 'history' && progress && progress.lastModified) {
          note += ' · ' + progress.lastModified.slice(0, 10);
        }
      }
    } else if (kind === 'series') {
      link.href = '/eink/series/' + itemID;
      note = item.booksCount + ' 卷';
    } else {
      link.href = '/eink/' + section + '/' + itemID;
    }
    link.className = 'tile';
    link.title = name;
    var label = document.createElement('strong');
    label.textContent = name;
    link.appendChild(label);
    if (note) {
      var status = document.createElement('span');
      status.textContent = note;
      link.appendChild(status);
    }
    return link;
  }

  function sizeTiles() {
    for (var i = 0; i < tiles.length; i++) {
      tiles[i].style.width = Math.max(1, tileWidth - 4) + 'px';
      tiles[i].style.height = Math.max(1, tileHeight - 4) + 'px';
      tiles[i].style.margin = '0 4px 4px 0';
    }
  }

  function render(items) {
    grid.textContent = '';
    tiles = [];
    if (!items.length) {
      message('暂无内容');
      return;
    }
    var fragment = document.createDocumentFragment();
    for (var i = 0; i < items.length; i++) {
      var link = tile(items[i]);
      fragment.appendChild(link);
      tiles.push(link);
    }
    sizeTiles();
    grid.appendChild(fragment);
  }

  function updatePager() {
    var pages = Math.max(1, Math.ceil(total / pageSize));
    pageNumber.max = pages;
    pageNumber.value = page + 1;
    byId('page-count').textContent = '/ ' + pages + ' 页';
    previous.disabled = page <= 0;
    next.disabled = page >= pages - 1;
  }

  function load() {
    if (pending) pending.abort();
    grid.setAttribute('aria-busy', 'true');
    previous.disabled = true;
    next.disabled = true;
    message('正在加载…');
    var url = endpoint;
    var separator = url.indexOf('?') === -1 ? '?' : '&';
    if (kind !== 'library') {
      url += separator + 'page=' + page + '&size=' + pageSize +
        (search ? '&search=' + encodeURIComponent(search) : '');
    }
    pending = request('GET', url, null, function (status, data) {
      pending = null;
      grid.setAttribute('aria-busy', 'false');
      if (handleSession(status)) return;
      if (status !== 200 || !data) {
        total = 0;
        page = 0;
        updatePager();
        message('加载失败，请刷新重试');
        return;
      }
      var items = data.content;
      if (kind === 'library') {
        var term = search.toLowerCase();
        var matching = data.filter(function (item) {
          return !term || item.name.toLowerCase().indexOf(term) !== -1;
        });
        total = matching.length;
        items = matching.slice(page * pageSize, (page + 1) * pageSize);
      } else {
        total = data.totalElements;
      }
      var last = Math.max(0, Math.ceil(total / pageSize) - 1);
      if (page > last) {
        page = last;
        rememberPage();
        load();
        return;
      }
      updatePager();
      render(items);
    });
  }

  function layout() {
    var width = Math.max(1, window.innerWidth - 16);
    var height = Math.max(1, window.innerHeight - byId('header').offsetHeight - byId('pager').offsetHeight);
    var cols = Math.min(8, Math.max(1, Math.floor(width / 170)));
    var rows = Math.min(12, Math.max(1, Math.floor(height / 66)));
    tileWidth = Math.floor(width / cols);
    tileHeight = Math.floor(height / rows);
    var size = cols * rows;
    if (pageSize === size) {
      sizeTiles();
      return;
    }
    page = Math.floor(page * (pageSize || size) / size);
    if (pageSize) rememberPage();
    pageSize = size;
    load();
  }

  function rememberPage() {
    var params = [];
    if (continuing) params.push('view=continue');
    if (search) params.push('search=' + encodeURIComponent(search));
    if (page > 0) params.push('page=' + (page + 1));
    window.history.replaceState(null, '', path + (params.length ? '?' + params.join('&') : ''));
  }

  function goTo(index) {
    if (!modal.hidden || pending || index === page || index < 0 || index >= Math.ceil(total / pageSize)) return;
    page = index;
    rememberPage();
    load();
  }

  window.__fk115EinkKey = function (action) {
    if (action === 'prev') goTo(page - 1);
    if (action === 'next') goTo(page + 1);
  };
  previous.onclick = function () { window.__fk115EinkKey('prev'); };
  next.onclick = function () { window.__fk115EinkKey('next'); };
  byId('jump').onsubmit = function (event) {
    event.preventDefault();
    goTo(Number(pageNumber.value) - 1);
  };
  byId('cancel').onclick = closeModal;
  document.addEventListener('keydown', function (event) {
    var key = event.key;
    if (!modal.hidden) {
      if (key === 'Escape' || event.keyCode === 27) {
        event.preventDefault();
        closeModal();
      } else if (key === 'Tab' || event.keyCode === 9) {
        event.preventDefault();
        (document.activeElement === byId('cancel') ? byId('reader-link') : byId('cancel')).focus();
      }
      return;
    }
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (key === 'ArrowLeft' || key === 'PageUp' || event.keyCode === 37 || event.keyCode === 33) {
      event.preventDefault();
      window.__fk115EinkKey('prev');
    }
    if (key === 'ArrowRight' || key === 'PageDown' || event.keyCode === 39 || event.keyCode === 34) {
      event.preventDefault();
      window.__fk115EinkKey('next');
    }
  });

  function scheduleLayout() {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(layout, 80);
  }
  window.addEventListener('resize', scheduleLayout);
  window.addEventListener('orientationchange', scheduleLayout);
  layout();
}());
