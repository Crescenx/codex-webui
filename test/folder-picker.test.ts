import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBreadcrumbs, computeTabCompletion, filterCandidates, folderEnv, folderName, inferHomeDir, isAuthorizedPath,
  isInsideRoot, isWindowsMountPath, normalizeTypedPath, parseInputForCompletion, recentDirectories, shortenWslPath,
  toWindowsDisplayPath, virtualChildrenForAncestor } from '../web/folder-picker.ts';

const roots = ['/home/user/projects', '/home/user/course/mf2501', '/mnt/d/docs'];
test('mounts, names, display paths and unambiguous homes', () => {
  for (const path of ['/mnt/d', '/mnt/C/', '/mnt/d/a b']) assert.equal(isWindowsMountPath(path), true);
  for (const path of ['/mnt', '/mnt/cd', '/home']) assert.equal(folderEnv(path), 'wsl');
  assert.equal(folderEnv('/mnt/C'), 'windows');
  assert.equal(toWindowsDisplayPath('/mnt/d/foo/bar'), 'D:\\foo\\bar');
  assert.equal(toWindowsDisplayPath('/home/user'), '/home/user');
  for (const path of ['/mnt/c', '/mnt/c/']) assert.equal(folderName(path), 'C:\\');
  assert.equal(folderName('/'), '/'); assert.equal(folderName(roots[1]), 'mf2501');
  assert.equal(inferHomeDir(roots), '/home/user'); assert.equal(inferHomeDir(['/mnt/d']), null);
  assert.equal(inferHomeDir([...roots, '/home/user2']), null);
  assert.equal(shortenWslPath('/home/user', '/home/user'), '~');
  assert.equal(shortenWslPath(roots[0], '/home/user'), '~/projects');
  assert.equal(shortenWslPath('/home/user2', '/home/user'), '/home/user2');
});
test('strict containment and sorted virtual ancestors', () => {
  assert.ok(isInsideRoot('/a/', '/a')); assert.ok(isInsideRoot('/', '/abc'));
  assert.ok(!isInsideRoot('/a/', '/ab')); assert.ok(!isInsideRoot('/', 'a'));
  assert.ok(!isAuthorizedPath('/home/user', roots)); assert.ok(isAuthorizedPath(roots[0] + '/a', roots));
  assert.deepEqual(virtualChildrenForAncestor('/', roots), ['/home', '/mnt']);
  assert.deepEqual(virtualChildrenForAncestor('/home/user/', roots), ['/home/user/course', '/home/user/projects']);
  assert.deepEqual(virtualChildrenForAncestor('/mnt', roots), ['/mnt/d']);
  assert.deepEqual(virtualChildrenForAncestor('/mnt/d', roots), ['/mnt/d/docs']);
});
test('drive, UNC, tilde, POSIX and relative input', () => {
  const norm = normalizeTypedPath;
  assert.deepEqual(norm('  '), {normalized:'', envHint:null, trailingSlash:false, windowsSyntax:false, needsServerResolve:false, isAbsolute:false});
  for (const path of ['D:', 'D:\\']) assert.equal(norm(path).normalized, '/mnt/d');
  assert.deepEqual(norm(' d:\\Docs\\\\a b\\'), {normalized:'/mnt/d/Docs/a b/', envHint:'windows', trailingSlash:true, windowsSyntax:true, needsServerResolve:false, isAbsolute:true});
  for (const server of ['WSL.LocalHost','wsl$']) assert.deepEqual(norm('\\\\'+server+'\\Ubuntu\\home\\a'), {
    normalized:'/home/a', envHint:'wsl', trailingSlash:false, windowsSyntax:false, needsServerResolve:false, isAbsolute:true,
  });
  assert.equal(norm('\\\\server\\share ').needsServerResolve, true); assert.equal(norm('\\\\server\\share ').normalized, '\\\\server\\share');
  assert.equal(norm('~/a').needsServerResolve, true); assert.equal(norm('~', '/home/u').normalized, '/home/u');
  assert.equal(norm('~/a', '/home/u').normalized, '/home/u/a');
  assert.equal(norm(' //mnt//d//a b /').normalized, '/mnt/d/a b /'); assert.equal(norm('/mnt').envHint, 'windows');
  assert.equal(norm(' abc ').normalized, 'abc '); assert.equal(norm('abc').isAbsolute, false);
});
test('completion distinguishes current directory, separators and partial leaves', () => {
  for (const [raw, current, base, prefix, exact, mode] of [
    ['/', null, '/', '', '/', 'path'], ['/tmp/', null, '/tmp', '', '/tmp', 'path'],
    ['/tmp', '/tmp', '/tmp', '', '/tmp', 'path'], ['/tmp', null, '/', 'tmp', '/tmp', 'path'],
    ['/tmp/foo', '/tmp', '/tmp', 'foo', '/tmp/foo', 'path'], [' f ', '/tmp', '/tmp', 'f', '/tmp', 'filter'],
  ] as const) {
    const parsed = parseInputForCompletion(raw,current);
    assert.deepEqual([parsed.baseDir, parsed.prefix, parsed.exactDir, parsed.mode], [base, prefix, exact, mode]);
  }
});
test('filtering and Tab extend common prefixes then enter the highlighted directory', () => {
  assert.deepEqual(filterCandidates(['/a/paper', '/b/app', '/b/apple'], 'AP'), ['/b/app','/b/apple','/a/paper']);
  assert.deepEqual(filterCandidates(['/b','/a'], ''), ['/a','/b']);
  assert.deepEqual(filterCandidates(['/mnt/c','/mnt/d'], 'd:'), ['/mnt/d']);
  const args = { candidates:['/mnt/d/Alpha','/mnt/d/alpine'], highlightedIndex:1, highlightExplicit:false, prefix:'a', windowsSyntax:true, env:'windows' as const };
  assert.deepEqual(computeTabCompletion(args), {nextInput:'D:\\Alp', enteredDir:null});
  assert.deepEqual(computeTabCompletion({...args,prefix:'alp'}), {nextInput:'D:\\alpine\\', enteredDir:args.candidates[1]});
  assert.deepEqual(computeTabCompletion({...args,highlightExplicit:true,highlightedIndex:10}), {nextInput:'D:\\alpine\\', enteredDir:args.candidates[1]});
  assert.deepEqual(computeTabCompletion({...args,candidates:['/mnt/c']}), {nextInput:'C:\\',enteredDir:'/mnt/c'});
  assert.deepEqual(computeTabCompletion({...args,candidates:['/']}), {nextInput:'/',enteredDir:'/'});
  assert.equal(computeTabCompletion({...args,candidates:[]}), null);
  assert.deepEqual(computeTabCompletion({...args,env:'wsl',windowsSyntax:false}), {nextInput:args.candidates[1]+'/',enteredDir:args.candidates[1]});
});
test('breadcrumbs and recent directories preserve authorization and environment', () => {
  assert.deepEqual(buildBreadcrumbs(null,roots), []);
  assert.deepEqual(buildBreadcrumbs('/mnt/d/docs',roots), [
    {label:'D:\\',path:'/mnt/d',title:'D:\\',authorized:false},
    {label:'docs',path:'/mnt/d/docs',title:'D:\\docs',authorized:true},
  ]);
  assert.equal(buildBreadcrumbs('/mnt',roots)[0].label,'Windows');
  assert.deepEqual(buildBreadcrumbs(roots[0],roots,'/home/user').map(i=>i.label),['~','projects']);
  assert.deepEqual(buildBreadcrumbs('/x',roots).map(i=>i.path),['/','/x']);
  const threads = [{cwd:'/private',updatedAt:5},{cwd:roots[0],updatedAt:1},{cwd:roots[1],updatedAt:3},
    {cwd:roots[0]+'/x', projectRoot:roots[0], updatedAt:4},{cwd:roots[2],updatedAt:2}];
  assert.deepEqual(recentDirectories(threads,t=>t.updatedAt,roots,'wsl'),[roots[0],roots[0]+'/x',roots[1]]);
  assert.deepEqual(recentDirectories(threads,()=>0,roots,'wsl',1),[roots[0]]);
  assert.deepEqual(recentDirectories(threads,t=>t.updatedAt,roots,'windows'),[roots[2]]);
});
