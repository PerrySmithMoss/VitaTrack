import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

const origin = process.env.SMOKE_API_ORIGIN ?? 'http://127.0.0.1:5500';
const id = process.env.SMOKE_ID ?? randomUUID();
const email = `release-smoke-${id}@example.invalid`;
const username = `smoke-${id}`;
const password = randomUUID();

async function graphql(query, variables = {}, cookie = '') {
  const response = await fetch(new URL('/graphql', origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.errors, undefined, 'GraphQL request should succeed');
  return {
    data: body.data,
    cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; '),
  };
}

// The public health route must be independent of GraphQL headers and sessions.
for (const headers of [{}, { cookie: 'accessToken=invalid; refreshToken=invalid' }]) {
  const health = await fetch(new URL('/healthz', origin), {
    headers, redirect: 'manual', signal: AbortSignal.timeout(10000),
  });
  assert.equal(health.status, 200);
  if (process.env.SMOKE_API_REVISION) assert.equal(health.headers.get('x-app-revision'), process.env.SMOKE_API_REVISION);
  assert.match(health.headers.get('content-type'), /^application\/json/);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.equal(health.headers.get('set-cookie'), null);
  assert.deepEqual(await health.json(), { status: 'ok' });
}
const head = await fetch(new URL('/healthz', origin), {
  method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10000),
});
assert.equal(head.status, 200);
if (process.env.SMOKE_API_REVISION) assert.equal(head.headers.get('x-app-revision'), process.env.SMOKE_API_REVISION);
assert.equal(head.headers.get('cache-control'), 'no-store');
assert.equal(await head.text(), '');
// Adding a public route must not weaken Apollo's existing CSRF protection.
const csrf = await fetch(new URL('/graphql?query=%7B__typename%7D', origin), {
  redirect: 'manual', signal: AbortSignal.timeout(10000),
});
assert.equal(csrf.status, 400);
console.log('Public GET/HEAD health checks and GraphQL CSRF protection passed');

assert.equal((await graphql('{ __typename }')).data.__typename, 'Query');
const registration = await graphql(
  'mutation ($email: String!, $password: String!, $username: String!) { createUser(email: $email, password: $password, username: $username) { data { id } } }',
  { email, password, username },
);
const userId = registration.data.createUser.data?.id;
assert.ok(userId, 'test user registration');
const loginQuery = 'mutation ($email: String!, $password: String!) { loginUserWithEmailAndPassword(email: $email, password: $password) { data { id } errors { field } } }';
assert.ok((await graphql(loginQuery, { email, password: 'invalid' })).data.loginUserWithEmailAndPassword.errors?.length);
const login = await graphql(loginQuery, { email, password });
assert.equal(login.data.loginUserWithEmailAndPassword.data?.id, userId);
const sessionCookies = Object.fromEntries(login.cookie.split('; ').map(cookie => cookie.split('=')));
const profile = await graphql(
  '{ getCurrentUser { data { id } } getCurrentUsersNutrition { data { id } } getUsersWorkouts { data { id } } }',
  {}, login.cookie,
);
assert.equal(profile.data.getCurrentUser.data?.id, userId);
assert.deepEqual(profile.data.getCurrentUsersNutrition.data, []);
assert.deepEqual(profile.data.getUsersWorkouts.data, []);
console.log('GraphQL registration, sign-in, nutrition and activity reads passed');

if (process.env.SMOKE_FOOD_DATA_FIXTURE) {
  function requestFood(action, value, cookie = '') {
    return fetch(new URL('/food-data', origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ action, value }),
      signal: AbortSignal.timeout(10000),
    });
  }

  async function lookup(action, value, cookie) {
    const response = await requestFood(action, value, cookie);
    if (response.status === 429) {
      assert.match(response.headers.get('retry-after') ?? '', /^[1-9][0-9]*$/);
    }
    return { status: response.status, data: await response.json() };
  }

  assert.equal((await lookup('search', 'banana')).status, 401);
  assert.equal((await lookup('search', 'banana', 'accessToken=forged')).status, 401);
  assert.equal((await lookup('search', 'banana', 'refreshToken=invalid')).status, 401);
  for (const value of [0, 1.5, '2709224', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await lookup('details', value, login.cookie)).status, 400);
  }
  const match = { id: 2709224, name: 'Banana, raw' };
  assert.deepEqual(await lookup('search', 'banana', login.cookie), { status: 200, data: [match] });
  const refreshCookie = `refreshToken=${sessionCookies.refreshToken}`;
  const renewed = await requestFood('search', 'banana', refreshCookie);
  assert.equal(renewed.status, 200);
  assert.match(renewed.headers.get('set-cookie') ?? '', /^accessToken=/);
  assert.deepEqual(await renewed.json(), [match]);
  assert.deepEqual(await lookup('details', match.id, login.cookie), {
    status: 200,
    data: {
      ...match,
      portions: [{ name: 'g', grams: 1 }, { name: '1 banana', grams: 126 }],
      nutrientsPer100g: { calories: 89, protein: 1.09, fat: 0.33, carbohydrate: 22.84, sugar: 12.23, sodium: 1 },
    },
  });
  assert.deepEqual(await lookup('search', 'rate limit', login.cookie), {
    status: 502, data: { message: 'Food lookup is unavailable' },
  });
  const extraLookups = await Promise.all(
    Array.from({ length: 12 }, () => lookup('search', 'banana', login.cookie)),
  );
  assert.ok(extraLookups.some(({ status }) => status === 429), 'the account limit is enforced');
  assert.ok(extraLookups.every(({ status }) => status === 200 || status === 429));
  const renewals = await Promise.all(
    Array.from({ length: 11 }, () => requestFood('search', 'banana', refreshCookie)),
  );
  for (const renewal of renewals) {
    assert.ok([200, 429].includes(renewal.status));
    assert.match(renewal.headers.get('set-cookie') ?? '', /^accessToken=/,
      'lookup exhaustion does not refund or block an admitted session renewal');
    await renewal.body?.cancel();
  }
  const tokenHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const expiredClaims = Buffer.from(JSON.stringify({
    id: userId, session: userId, tokenUse: 'access', exp: 1,
  })).toString('base64url');
  const unsigned = `${tokenHeader}.${expiredClaims}`;
  const signature = createHmac('sha256', 'fixture-signing-key-for-smoke-tests').update(unsigned).digest('base64url');
  const expiredAccess = `accessToken=${unsigned}.${signature}`;
  const limitedRenewal = await requestFood('search', 'banana', `${expiredAccess}; ${refreshCookie}`);
  assert.equal(limitedRenewal.status, 429);
  assert.equal(limitedRenewal.headers.get('retry-after'), '10');
  assert.equal(limitedRenewal.headers.get('x-access-token'), null);
  assert.equal(limitedRenewal.headers.get('set-cookie'), null);
  assert.deepEqual(await limitedRenewal.json(), {
    message: 'Too many session renewals. Please try again shortly.',
  });
  console.log('Food lookup, provider errors and independent session renewal limits passed');
}

const currentUserQuery = '{ getCurrentUser { data { id } } }';
for (const [cookie, use] of [['accessToken', 'access'], ['refreshToken', 'refresh']]) {
  const claims = JSON.parse(Buffer.from(sessionCookies[cookie].split('.')[1], 'base64url'));
  assert.equal(claims.tokenUse, use);
  assert.equal(claims.password, undefined);
}
const wrongToken = await graphql(currentUserQuery, {}, `accessToken=${sessionCookies.refreshToken}`);
assert.equal(wrongToken.data.getCurrentUser, null, 'refresh token cannot authenticate an API request');
const refreshed = await graphql(currentUserQuery, {}, `refreshToken=${sessionCookies.refreshToken}`);
assert.equal(refreshed.data.getCurrentUser.data.id, userId);
assert.match(refreshed.cookie, /^accessToken=/);

const otherEmail = `release-smoke-other-${id}@example.invalid`;
const otherRegistration = await graphql(
  'mutation ($email: String!, $password: String!, $username: String!) { createUser(email: $email, password: $password, username: $username) { data { id } } }',
  { email: otherEmail, password, username: `other-${username}` },
);
const otherUserId = otherRegistration.data.createUser.data?.id;
assert.ok(otherUserId);

const workoutInput = { name: 'Owner workout', time: new Date().toISOString() };
const createWorkout = `mutation ($name: String!, $time: String!) {
  createWorkout(name: $name, startTime: $time, endTime: $time,
    exercises: [{name: "Squat", category: "Legs", exerciseType: "Strength", strengthSets: [{}]}]) {
    data { id name exercises { id } }
  }
}`;
const ownerWorkout = (await graphql(createWorkout, workoutInput, login.cookie)).data.createWorkout.data;
const otherWorkout = (await graphql(createWorkout, workoutInput, otherRegistration.cookie)).data.createWorkout.data;
assert.ok(ownerWorkout?.exercises[0]?.id);
assert.ok(otherWorkout?.exercises[0]?.id);

const editWorkout = `mutation ($workout: Float!, $exercise: Int!, $time: String!, $name: String!) {
  editWorkout(workoutId: $workout, name: $name, startTime: $time, endTime: $time,
    exercises: [{id: $exercise, name: "Squat", category: "Legs", exerciseType: "Strength", strengthSets: [{}]}]) {
    data { id name }
    errors { field }
  }
}`;
const ownerIds = { workout: Number(ownerWorkout.id), exercise: Number(ownerWorkout.exercises[0].id), time: workoutInput.time, name: 'Edited' };
assert.equal((await graphql(editWorkout, ownerIds, login.cookie)).data.editWorkout.data.name, 'Edited');
assert.equal((await graphql(editWorkout, ownerIds, otherRegistration.cookie)).data.editWorkout.data, null);
const crossExercise = { ...ownerIds, exercise: Number(otherWorkout.exercises[0].id), name: 'Unauthorized edit' };
assert.equal((await graphql(editWorkout, crossExercise, login.cookie)).data.editWorkout.data, null);
const deletes = `mutation ($workout: Float!, $exercise: Float!) {
  deleteWorkout(workoutId: $workout)
  deleteExercise(exerciseId: $exercise)
}`;
assert.deepEqual(
  { ...(await graphql(deletes, ownerIds, otherRegistration.cookie)).data },
  { deleteWorkout: false, deleteExercise: false },
);
const ownerWorkouts = await graphql('{ getUsersWorkouts { data { id name exercises { id } } } }', {}, login.cookie);
assert.deepEqual(ownerWorkouts.data.getUsersWorkouts.data, [{ ...ownerWorkout, name: 'Edited' }]);

const nutritionMutation = `mutation ($date: DateTime!) {
  addNutritionWithFoods(foods: [], nutritionInput: {date: $date}) {
    data { id userId }
    errors { field }
  }
}`;
const date = new Date().toISOString();
const ownerNutrition = (await graphql(nutritionMutation, { date }, login.cookie)).data.addNutritionWithFoods.data;
const otherNutrition = (await graphql(nutritionMutation, { date }, otherRegistration.cookie)).data.addNutritionWithFoods.data;
assert.equal(ownerNutrition?.userId, userId);
assert.equal(otherNutrition?.userId, otherUserId);
assert.notEqual(ownerNutrition.id, otherNutrition.id);

const addFood = `mutation ($nutrition: Int!, $date: DateTime!) {
  addFood(nutritionId: $nutrition, date: $date, foodInput: {
    name: "Test food", mealName: "Breakfast", numOfServings: 1, servingSize: "1 portion",
    calories: 1, protein: 0, fat: 0, carbohydrate: 0, sugar: 0, sodium: 0
  }) { data { id nutritionId } errors { field } }
}`;
const foodInput = { nutrition: Number(ownerNutrition.id), date };
assert.ok((await graphql(addFood, foodInput, login.cookie)).data.addFood.data?.id);
assert.equal((await graphql(addFood, foodInput, otherRegistration.cookie)).data.addFood.data, null);
console.log('Token separation and workout, exercise, and nutrition ownership checks passed');
