import { ServerContext } from '@librepieces/plugin-sdk/server'

export const vendorSdk = {
    register({ ctx }: { ctx: ServerContext }): void {
        ctx.http.route({
            method: 'GET',
            path: '/sdk.js',
            access: 'public',
            handler: async () => ({
                headers: {
                    'content-type': 'application/javascript; charset=utf-8',
                    'cache-control': 'public, max-age=300',
                    'x-content-type-options': 'nosniff',
                },
                body: VENDOR_SDK_SOURCE,
            }),
        })
    },
}

const VENDOR_SDK_SOURCE = String.raw`(function () {
  'use strict';
  var SDK_VERSION = '0.17.0';
  var CLIENT = {
    INIT: 'CLIENT_INIT',
    AUTHENTICATION_FAILED: 'CLIENT_AUTHENTICATION_FAILED',
    CONFIGURATION_FINISHED: 'CLIENT_CONFIGURATION_FINISHED',
    ROUTE_CHANGED: 'CLIENT_ROUTE_CHANGED',
    BUILDER_HOME_BUTTON_CLICKED: 'CLIENT_BUILDER_HOME_BUTTON_CLICKED',
    SHOW_CONNECTION_IFRAME: 'CLIENT_SHOW_CONNECTION_IFRAME',
    NEW_CONNECTION_DIALOG_CLOSED: 'CLIENT_NEW_CONNECTION_DIALOG_CLOSED',
    CONNECTION_NAME_IS_INVALID: 'CLIENT_CONNECTION_NAME_IS_INVALID',
    CONNECTION_PIECE_NOT_FOUND: 'CLIENT_CONNECTION_PIECE_NOT_FOUND',
    SHOW_MCP_IFRAME: 'CLIENT_SHOW_MCP_IFRAME',
    MCP_SETTINGS_DIALOG_CLOSED: 'CLIENT_MCP_SETTINGS_DIALOG_CLOSED',
    MCP_OAUTH_APPROVED: 'CLIENT_MCP_OAUTH_APPROVED',
    MCP_OAUTH_DENIED: 'CLIENT_MCP_OAUTH_DENIED'
  };
  var VENDOR = {
    INIT: 'VENDOR_INIT',
    ROUTE_CHANGED: 'VENDOR_ROUTE_CHANGED'
  };

  function trimTrailingSlash(value) {
    return value.replace(/\/+$/, '');
  }

  function normalizePrefix(prefix) {
    if (typeof prefix !== 'string' || prefix === '' || prefix === '/') {
      return '';
    }
    var withLeading = prefix.charAt(0) === '/' ? prefix : '/' + prefix;
    return trimTrailingSlash(withLeading);
  }

  function pick(value, fallback) {
    return value === undefined ? fallback : value;
  }

  function Activepieces() {
    this.config = null;
    this.instanceOrigin = null;
    this.frame = null;
    this.session = null;
    this.listeners = [];
  }

  Activepieces.prototype.configure = function (params) {
    var self = this;
    if (!params || typeof params.instanceUrl !== 'string' || typeof params.jwtToken !== 'string') {
      return Promise.reject(new Error('activepieces.configure needs instanceUrl and jwtToken'));
    }
    this.removeFrame();
    this.config = {
      instanceUrl: trimTrailingSlash(params.instanceUrl),
      jwtToken: params.jwtToken,
      prefix: normalizePrefix(params.prefix),
      embedding: params.embedding || {}
    };
    this.instanceOrigin = new URL(this.config.instanceUrl).origin;
    this.session = null;
    var containerId = this.config.embedding.containerId;
    if (!containerId) {
      return Promise.resolve();
    }
    var container = document.getElementById(containerId);
    if (!container) {
      return Promise.reject(new Error('activepieces.configure: no element with id ' + containerId));
    }
    return new Promise(function (resolve, reject) {
      var frame = self.createFrame({ style: 'width:100%;height:100%;border:none;' });
      self.frame = frame;
      self.listen(frame, function (event) {
        var data = event.data;
        switch (data.type) {
          case CLIENT.INIT:
            self.sendInit(frame, self.config.embedding.initialRoute, false);
            break;
          case CLIENT.AUTHENTICATION_FAILED:
            reject(data.data);
            break;
          case CLIENT.CONFIGURATION_FINISHED:
            resolve();
            break;
          case CLIENT.ROUTE_CHANGED:
            self.onRouteChanged(data.data && data.data.route);
            break;
          case CLIENT.BUILDER_HOME_BUTTON_CLICKED:
            self.onHomeButtonClicked(data.data && data.data.route);
            break;
        }
      });
      container.appendChild(frame);
    });
  };

  Activepieces.prototype.navigate = function (params) {
    if (!this.frame || !this.frame.contentWindow || !params || typeof params.route !== 'string') {
      return;
    }
    this.frame.contentWindow.postMessage({ type: VENDOR.ROUTE_CHANGED, data: { vendorRoute: params.route } }, this.instanceOrigin);
  };

  Activepieces.prototype.extractActivepiecesRouteFromUrl = function (params) {
    var url = new URL(params.vendorUrl);
    var route = url.pathname + url.search;
    var prefix = this.config ? this.config.prefix : '';
    if (prefix !== '' && (route === prefix || route.indexOf(prefix + '/') === 0 || route.indexOf(prefix + '?') === 0)) {
      route = route.slice(prefix.length);
    }
    if (route === '' || route.charAt(0) !== '/') {
      route = '/' + route;
    }
    return route;
  };

  Activepieces.prototype.connect = function (params) {
    if (!params || typeof params.pieceName !== 'string') {
      return Promise.reject(new Error('activepieces.connect needs pieceName'));
    }
    var query = new URLSearchParams();
    query.set('pieceName', params.pieceName);
    query.set('randomId', String(Date.now()) + Math.random().toString(36).slice(2));
    if (typeof params.connectionName === 'string' && params.connectionName.length > 0) {
      query.set('connectionName', params.connectionName);
    }
    return this.openDialog({
      route: '/embed/connections?' + query.toString(),
      newWindow: params.newWindow,
      showOn: CLIENT.SHOW_CONNECTION_IFRAME,
      handle: function (data, done) {
        switch (data.type) {
          case CLIENT.NEW_CONNECTION_DIALOG_CLOSED:
            done(null, data.data || {});
            break;
          case CLIENT.CONNECTION_NAME_IS_INVALID:
          case CLIENT.CONNECTION_PIECE_NOT_FOUND:
            done(new Error((data.data && data.data.error) || data.type));
            break;
        }
      }
    });
  };

  Activepieces.prototype.mcpSettings = function () {
    return this.openDialog({
      route: '/embed/mcp',
      showOn: CLIENT.SHOW_MCP_IFRAME,
      handle: function (data, done) {
        if (data.type === CLIENT.MCP_SETTINGS_DIALOG_CLOSED) {
          done(null, undefined);
        }
      }
    });
  };

  Activepieces.prototype.authorizeMcp = function (params) {
    if (!params || typeof params.authRequestId !== 'string') {
      return Promise.reject(new Error('activepieces.authorizeMcp needs authRequestId'));
    }
    return this.openDialog({
      route: '/embed/mcp-authorize?authRequestId=' + encodeURIComponent(params.authRequestId),
      showOn: CLIENT.SHOW_MCP_IFRAME,
      handle: function (data, done) {
        if (data.type === CLIENT.MCP_OAUTH_APPROVED) {
          done(null, { denied: false, redirectUrl: data.data && data.data.redirectUrl });
        }
        if (data.type === CLIENT.MCP_OAUTH_DENIED) {
          done(null, { denied: true });
        }
      }
    });
  };

  Activepieces.prototype.request = function (params) {
    var self = this;
    if (!params || typeof params.path !== 'string') {
      return Promise.reject(new Error('activepieces.request needs path'));
    }
    return this.ensureSession().then(function (session) {
      return self.callApi({ session: session, path: params.path, method: params.method || 'GET', body: params.body, queryParams: params.queryParams });
    });
  };

  Activepieces.prototype.generateMcpToken = function () {
    var self = this;
    return this.ensureSession().then(function (session) {
      if (!session.projectId) {
        throw new Error('The embedded user has no project');
      }
      return self.callApi({ session: session, path: '/projects/' + encodeURIComponent(session.projectId) + '/mcp-server/token', method: 'POST', body: {} });
    });
  };

  Activepieces.prototype.ensureSession = function () {
    var self = this;
    if (!this.config) {
      return Promise.reject(new Error('Call activepieces.configure first'));
    }
    if (!this.session) {
      this.session = fetch(this.config.instanceUrl + '/api/v1/managed-authn/external-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ externalAccessToken: this.config.jwtToken })
      }).then(readResponse).then(function (body) {
        return { token: body.token, projectId: body.projectId };
      }).catch(function (error) {
        self.session = null;
        throw error;
      });
    }
    return this.session;
  };

  Activepieces.prototype.callApi = function (params) {
    var url = this.config.instanceUrl + '/api/v1' + (params.path.charAt(0) === '/' ? params.path : '/' + params.path);
    if (params.queryParams) {
      var query = new URLSearchParams(params.queryParams).toString();
      if (query.length > 0) {
        url += (url.indexOf('?') === -1 ? '?' : '&') + query;
      }
    }
    var headers = { Authorization: 'Bearer ' + params.session.token };
    var init = { method: params.method, headers: headers };
    if (params.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(params.body);
    }
    return fetch(url, init).then(readResponse);
  };

  Activepieces.prototype.openDialog = function (params) {
    var self = this;
    if (!this.config) {
      return Promise.reject(new Error('Call activepieces.configure first'));
    }
    return new Promise(function (resolve, reject) {
      var popup = null;
      var frame = null;
      var target = null;
      var stop = function () {};
      var done = function (error, value) {
        stop();
        if (frame && frame.parentNode) {
          frame.parentNode.removeChild(frame);
        }
        if (popup && !popup.closed) {
          popup.close();
        }
        if (error) {
          reject(error);
        }
        else {
          resolve(value);
        }
      };
      var onMessage = function (event) {
        var data = event.data;
        if (data.type === CLIENT.INIT) {
          self.sendInit(target, params.route, true);
          return;
        }
        if (data.type === CLIENT.AUTHENTICATION_FAILED) {
          done(new Error('Authentication failed'));
          return;
        }
        if (data.type === params.showOn) {
          if (frame) {
            frame.style.display = 'block';
          }
          return;
        }
        params.handle(data, done);
      };
      if (params.newWindow) {
        var size = params.newWindow;
        var features = ['popup=yes'];
        ['width', 'height', 'top', 'left'].forEach(function (key) {
          if (typeof size[key] === 'number') {
            features.push(key + '=' + size[key]);
          }
        });
        popup = window.open(self.embedUrl(), '_blank', features.join(','));
        if (!popup) {
          reject(new Error('The browser blocked the connection window'));
          return;
        }
        target = { contentWindow: popup };
        stop = self.listenToWindow(function () { return popup; }, onMessage);
        return;
      }
      frame = self.createFrame({ style: 'display:none;position:fixed;top:0;left:0;width:100vw;height:100vh;border:none;z-index:2147483647;background:transparent;color-scheme:normal;' });
      frame.setAttribute('allowtransparency', 'true');
      target = frame;
      stop = self.listen(frame, onMessage);
      document.body.appendChild(frame);
    });
  };

  Activepieces.prototype.embedUrl = function () {
    return this.config.instanceUrl + '/embed?currentDate=' + Date.now();
  };

  Activepieces.prototype.createFrame = function (params) {
    var frame = document.createElement('iframe');
    frame.src = this.embedUrl();
    frame.setAttribute('style', params.style);
    frame.setAttribute('allow', 'clipboard-read; clipboard-write');
    return frame;
  };

  Activepieces.prototype.listen = function (frame, handler) {
    return this.listenToWindow(function () { return frame.contentWindow; }, handler);
  };

  Activepieces.prototype.listenToWindow = function (getWindow, handler) {
    var self = this;
    var listener = function (event) {
      if (event.origin !== self.instanceOrigin || event.source !== getWindow() || !event.data || typeof event.data.type !== 'string') {
        return;
      }
      handler(event);
    };
    window.addEventListener('message', listener);
    this.listeners.push(listener);
    return function () {
      window.removeEventListener('message', listener);
      self.listeners = self.listeners.filter(function (candidate) { return candidate !== listener; });
    };
  };

  Activepieces.prototype.sendInit = function (target, initialRoute, isDialog) {
    if (!target || !target.contentWindow) {
      return;
    }
    var embedding = this.config.embedding;
    var builder = embedding.builder || {};
    var dashboard = embedding.dashboard || {};
    var styling = embedding.styling || {};
    var analytics = embedding.analytics || {};
    var data = {
      jwtToken: this.config.jwtToken,
      mode: styling.mode,
      locale: pick(embedding.locale, 'en'),
      initialRoute: pick(initialRoute, '/'),
      hideSidebar: pick(dashboard.hideSidebar, false),
      hideFlowNameInBuilder: pick(builder.hideFlowName, false),
      hideConnectionsInBuilder: pick(builder.hideConnections, true),
      disableNavigationInBuilder: pick(builder.disableNavigation, false),
      hideFolders: pick(embedding.hideFolders, false),
      hideTables: pick(embedding.hideTables, false),
      sdkVersion: SDK_VERSION,
      fontUrl: styling.fontUrl,
      fontFamily: styling.fontFamily,
      hideExportAndImportFlow: pick(embedding.hideExportAndImportFlow, false),
      emitHomeButtonClickedEvent: typeof builder.homeButtonClickedHandler === 'function',
      homeButtonIcon: pick(builder.homeButtonIcon, 'logo'),
      hideDuplicateFlow: pick(embedding.hideDuplicateFlow, false),
      hideFlowsPageNavbar: pick(dashboard.hideFlowsPageNavbar, false),
      hidePageHeader: pick(dashboard.hidePageHeader, false),
      hideActiveUsers: pick(embedding.hideActiveUsers, false),
      hideGlobalSearch: pick(embedding.hideGlobalSearch, false),
      hideReplaceConnection: pick(embedding.hideReplaceConnection, false),
      formulasDocsUrl: embedding.formulasDocsUrl,
      gtmContainerId: isDialog ? undefined : analytics.gtmContainerId,
      clarityProjectId: isDialog ? undefined : analytics.clarityProjectId
    };
    target.contentWindow.postMessage({ type: VENDOR.INIT, data: data }, this.instanceOrigin);
  };

  Activepieces.prototype.onRouteChanged = function (route) {
    var navigation = this.config.embedding.navigation;
    if (typeof route !== 'string' || !navigation || typeof navigation.handler !== 'function') {
      return;
    }
    navigation.handler({ route: this.config.prefix + route });
  };

  Activepieces.prototype.onHomeButtonClicked = function (route) {
    var builder = this.config.embedding.builder;
    if (builder && typeof builder.homeButtonClickedHandler === 'function') {
      builder.homeButtonClickedHandler({ route: route });
    }
  };

  Activepieces.prototype.removeFrame = function () {
    this.listeners.forEach(function (listener) {
      window.removeEventListener('message', listener);
    });
    this.listeners = [];
    if (this.frame && this.frame.parentNode) {
      this.frame.parentNode.removeChild(this.frame);
    }
    this.frame = null;
  };

  function readResponse(response) {
    return response.text().then(function (text) {
      var body = text.length === 0 ? null : parseJson(text);
      if (!response.ok) {
        var error = new Error('Request failed with status ' + response.status);
        error.status = response.status;
        error.body = body;
        throw error;
      }
      return body;
    });
  }

  function parseJson(text) {
    try {
      return JSON.parse(text);
    }
    catch (error) {
      return text;
    }
  }

  window.activepieces = new Activepieces();
})();
`
