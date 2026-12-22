import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverProject } from '../src/discovery/project.js';
import {
  extractServerRoutes,
  mayDeclareRoutes,
  toRoutePath,
} from '../src/discovery/server-routes.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

function routesOf(files: Record<string, string>): Record<string, string> {
  const found = extractServerRoutes(new Map(Object.entries(files)));
  return Object.fromEntries(found.map((route) => [route.urlPath, route.methods.join(',')]));
}

describe('toRoutePath', () => {
  it('writes dynamic parts the Next.js way and tidies slashes', () => {
    expect(toRoutePath('/users/:id')).toBe('/users/[id]');
    expect(toRoutePath('/users/{id}/posts/{slug?}')).toBe('/users/[id]/posts/[slug]');
    expect(toRoutePath('<int:pk>/edit', 'items')).toBe('/items/[pk]/edit');
    expect(toRoutePath('files/*')).toBe('/files/[slug]');
    expect(toRoutePath('//a//b/')).toBe('/a/b');
  });

  it('refuses paths that are not plain addresses', () => {
    expect(toRoutePath('/a b')).toBeUndefined();
    expect(toRoutePath('/x/${id}')).toBeUndefined();
    expect(toRoutePath('/a?b=1')).toBeUndefined();
  });
});

describe('mayDeclareRoutes', () => {
  it('reads source files and leaves out tests, type files and other file types', () => {
    expect(mayDeclareRoutes('src/server.js')).toBe(true);
    expect(mayDeclareRoutes('app/views.py')).toBe(true);
    expect(mayDeclareRoutes('tests/server.test.js')).toBe(false);
    expect(mayDeclareRoutes('src/api.spec.ts')).toBe(false);
    expect(mayDeclareRoutes('app/test_views.py')).toBe(false);
    expect(mayDeclareRoutes('types/x.d.ts')).toBe(false);
    expect(mayDeclareRoutes('README.md')).toBe(false);
  });
});

describe('extractServerRoutes', () => {
  it('finds Express-style routes and chained route()', () => {
    const found = routesOf({
      'server.js': [
        "app.get('/', h);",
        "app.post('/api/login', h);",
        'router.delete(`/api/items/:id`, h);',
        "app.route('/api/cart').get(a).post(b);",
        "adminRouter.get('/admin', h);",
        "app.all('/ping', h);",
      ].join('\n'),
    });
    expect(found).toEqual({
      '/': 'GET',
      '/api/login': 'POST',
      '/api/items/[id]': 'DELETE',
      '/api/cart': 'GET,POST',
      '/admin': 'GET',
      '/ping': 'GET,POST',
    });
  });

  it('ignores client calls such as axios and fetch, and template strings with variables', () => {
    const found = routesOf({
      'client.js': [
        "api.get('/users');",
        "axios.post('/login', body);",
        "http.get('/health');",
        'app.get(`/x/${id}`, h);',
        "supertest(app).get('/from-test');",
      ].join('\n'),
    });
    expect(found).toEqual({});
  });

  it('finds NestJS controller routes with their prefix', () => {
    const found = routesOf({
      'users.controller.ts': [
        "@Controller('users')",
        'export class UsersController {',
        '  @Get() list() {}',
        "  @Get(':id') one() {}",
        '  @Post() create() {}',
        '}',
      ].join('\n'),
    });
    expect(found).toEqual({ '/users': 'GET,POST', '/users/[id]': 'GET' });
  });

  it('finds Flask and FastAPI routes, with methods and prefixes', () => {
    const found = routesOf({
      'app.py': [
        "@app.route('/')",
        "@app.route('/login', methods=['GET', 'POST'])",
        "@app.get('/api/items/{item_id}')",
        "@bp.post('/api/pay')",
      ].join('\n'),
      'routers/users.py': ['router = APIRouter(prefix="/v1")', '@router.get("/users")'].join('\n'),
    });
    expect(found).toEqual({
      '/': 'GET',
      '/login': 'GET,POST',
      '/api/items/[item_id]': 'GET',
      '/api/pay': 'POST',
      '/v1/users': 'GET',
    });
  });

  it('adds the prefix an Express app mounts a router file under', () => {
    const found = routesOf({
      'server/index.js': [
        "const express = require('express');",
        "const users = require('./routes/users');",
        "import admin from './routes/admin.js';",
        'const app = express();',
        "app.use('/api/ai', auth, rateLimit({ windowMs: 60_000 }), require('./routes/ai'));",
        "app.use('/api/users', users);",
        "app.use('/admin', admin);",
        "app.get('/health', (req, res) => res.send('ok'));",
      ].join('\n'),
      'server/routes/ai.js': "router.post('/stylist', handler);\nrouter.post('/tryon', handler);",
      'server/routes/users.js': [
        "const posts = require('./posts');",
        "router.get('/:id', show);",
        "router.use('/:id/posts', posts);",
      ].join('\n'),
      'server/routes/posts.js': "router.get('/', list);",
      'server/routes/admin.js': "router.delete('/cache', clear);",
    });
    expect(found).toEqual({
      '/admin/cache': 'DELETE',
      '/api/ai/stylist': 'POST',
      '/api/ai/tryon': 'POST',
      '/api/users/[id]': 'GET',
      '/api/users/[id]/posts': 'GET',
      '/health': 'GET',
    });
  });

  it('adds FastAPI include_router and Flask register_blueprint prefixes', () => {
    const found = routesOf({
      'app/main.py': [
        'from fastapi import FastAPI',
        'from app.routers import items',
        'from .routers.chat import router as chat_router',
        'app = FastAPI()',
        'app.include_router(items.router, prefix="/api/items", tags=["items"])',
        "app.include_router(chat_router, prefix='/api')",
      ].join('\n'),
      'app/routers/items.py': '@router.get("/{item_id}")\ndef read(item_id: int): ...',
      'app/routers/chat.py': 'router = APIRouter(prefix="/chat")\n@router.post("/send")',
      'web/app.py': [
        'from web.shop import shop_bp',
        "app.register_blueprint(shop_bp, url_prefix='/shop')",
      ].join('\n'),
      'web/shop.py': "@shop_bp.route('/cart', methods=['POST'])",
    });
    expect(found).toEqual({
      '/api/chat/send': 'POST',
      '/api/items/[item_id]': 'GET',
      '/shop/cart': 'POST',
    });
  });

  it('keeps a router as it is when the file that mounts it cannot be followed', () => {
    const found = routesOf({
      'index.js': "app.use('/api', require('express-router-pkg'));\napp.use('/v2', makeRouter());",
      'routes.js': "router.get('/ping', pong);",
    });
    expect(found).toEqual({ '/ping': 'GET' });
  });

  it('finds Django urls, including a prefix added by include()', () => {
    const found = routesOf({
      'project/urls.py': [
        'urlpatterns = [',
        "  path('admin/', admin.site.urls),",
        "  path('api/', include('shop.urls')),",
        "  path('accounts/<int:pk>/', views.account),",
        "  re_path(r'^legacy/(?P<slug>[\\w-]+)/$', views.legacy),",
        "  re_path(r'^(a|b)/$', views.skip),",
        ']',
      ].join('\n'),
      'shop/urls.py':
        "urlpatterns = [ path('items/', views.items), path('items/<int:id>/', views.item) ]",
    });
    expect(found['/admin']).toBe('GET,POST');
    expect(found['/accounts/[pk]']).toBe('GET,POST');
    expect(found['/api/items']).toBe('GET,POST');
    expect(found['/api/items/[id]']).toBe('GET,POST');
    expect(found['/legacy/[slug]']).toBe('GET,POST');
    expect(Object.keys(found).some((path) => path.includes('(a|b)'))).toBe(false);
  });

  it('finds Laravel routes, adding /api for routes/api.php', () => {
    const found = routesOf({
      'routes/web.php':
        "Route::get('/', fn() => 1); Route::post('/login', [A::class, 'b']); Route::get('/users/{id}', c);",
      'routes/api.php': "Route::post('/webhooks/stripe', c);",
    });
    expect(found).toEqual({
      '/': 'GET',
      '/login': 'POST',
      '/users/[id]': 'GET',
      '/api/webhooks/stripe': 'POST',
    });
  });

  it('finds Rails routes and resources', () => {
    const found = routesOf({
      'config/routes.rb': [
        "get '/health', to: 'h#i'",
        'post "/webhooks/stripe", to: "w#s"',
        'resources :orders',
      ].join('\n'),
    });
    expect(found['/health']).toBe('GET');
    expect(found['/webhooks/stripe']).toBe('POST');
    expect(found['/orders']).toBe('GET,POST');
    expect(found['/orders/[id]']).toBe('GET,PUT,PATCH,DELETE');
  });

  it('finds Go routes from net/http, gin, echo and chi', () => {
    const found = routesOf({
      'main.go': [
        'http.HandleFunc("/ping", h)',
        'mux.HandleFunc("POST /orders", h)',
        'r.GET("/api/items/:id", h)',
        'e.POST("/login", h)',
        'r.Get("/status", h)',
        'name := r.URL.Query().Get("name")',
      ].join('\n'),
    });
    expect(found).toEqual({
      '/ping': 'GET,POST',
      '/orders': 'POST',
      '/api/items/[id]': 'GET',
      '/login': 'POST',
      '/status': 'GET',
    });
  });

  it('finds Spring routes with the class prefix', () => {
    const found = routesOf({
      'OrderController.java': [
        '@RestController',
        '@RequestMapping("/api/orders")',
        'public class OrderController {',
        '  @GetMapping("/{id}") Order one() {}',
        '  @PostMapping Order create() {}',
        '}',
      ].join('\n'),
    });
    expect(found).toEqual({ '/api/orders': 'POST', '/api/orders/[id]': 'GET' });
  });
});

describe('discoverProject on a non-Next.js project', () => {
  it('fills the API routes from the route code and leaves out test files', async () => {
    const dir = await createTempDir();
    const write = async (path: string, content: string): Promise<void> => {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content, 'utf8');
    };
    await write('package.json', '{"dependencies":{"express":"^4"}}');
    await write('server.js', "app.get('/admin', h); app.post('/api/redeem', h);");
    await write('tests/server.test.js', "app.get('/only-in-tests', h);");
    const discovery = await discoverProject(dir);
    expect(
      discovery.apiRoutes.map((route) => `${route.methods.join(',')} ${route.urlPath}`),
    ).toEqual(['GET /admin', 'POST /api/redeem']);
    expect(discovery.apiRoutes[0]?.filePath).toBe('server.js');
  });
});
