import { absoluteRoutes, relativeRoutes, RouteConfig, RouteNode } from '@popup/popupX/constants/routes';

/** Every route with its full path and its own settings. */
function list(relative: RouteNode, absolute: RouteNode): { path: string; config: RouteConfig }[] {
    return Object.keys(relative)
        .filter((key) => !['path', 'config'].includes(key))
        .flatMap((key) => {
            const route = relative[key] as unknown as RouteNode;
            const full = absolute[key] as unknown as RouteNode;
            return [{ path: full.path, config: (route.config ?? {}) as RouteConfig }, ...list(route, full)];
        });
}

test('every back arrow leads to a page', () => {
    const { settings, home, onboarding } = relativeRoutes;
    const routes = list({ settings, home, onboarding } as unknown as RouteNode, absoluteRoutes as unknown as RouteNode);
    const known = routes.map(({ path }) => path);
    const lost = routes
        .filter(({ path, config }) => !config.hideBackArrow && path !== absoluteRoutes.settings.path)
        .filter(({ path, config }) => {
            const parts = path.split('/');
            return !known.includes(parts.slice(0, parts.length - (config.navBackSteps ?? 1)).join('/'));
        });
    expect(lost).toEqual([]);
    expect(routes.length).toBeGreaterThan(40);
});
