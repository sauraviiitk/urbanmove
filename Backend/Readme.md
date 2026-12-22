# User Authentication Module

This module provides user authentication functionality for the **UrbanMove** application. It includes user registration, login, and token-based authentication using **Node.js**, **Express**, **MongoDB**, and **JWT**.

---

## Features

- **User Registration**: Allows new users to register with their email, password, and other details.
- **User Login**: Authenticates users and generates a JSON Web Token (JWT) for session management.
- **Password Hashing**: Ensures secure storage of passwords using **bcrypt.js**.
- **Token-Based Authentication**: Issues JWT tokens for secure communication between the client and server.

---

## Prerequisites

Before running the project, ensure you have the following installed:

- **Node.js** (v14 or higher)
- **MongoDB** (local or cloud instance)
- **npm** (Node Package Manager)

---

## Installation

1. Clone the repository:
   ```bash
   git clone https://github.com/your-repo/urbanmove.git
   cd urbanmove/Backend
   ```
2. Install dependencies:
   npm install
3. Create a .env file in the Backend directory and add the following environment variables:
   MONGO_URI=your_mongodb_connection_string
   JWT_SECRET=your_jwt_secret
   PORT=5000
4. start the server :
   npm start

API Endpoints

1. Register User
   Endpoint: POST /api/register
   Description: Registers a new user.
   Request Body:
   {
   "firstname": "John",
   "lastname": "Doe",
   "email": "john.doe@example.com",
   "password": "password123"
   }
   Response:

{
"message": "User registered successfully",
"token": "jwt_token_here",
"user": {
"id": "user_id",
"firstname": "John",
# Backend — User Authentication

This document describes the authentication module used by the UrbanMove backend.
It explains how to set up, run, and use the user authentication API, plus important implementation notes for developers.

---

## Quick summary

- Tech: Node.js, Express, MongoDB (Mongoose), bcryptjs, jsonwebtoken (JWT)
- Responsibilities: register users, login, protect routes via JWT, logout (blacklist token)

---

## Files of interest

- `controllers/user.controllers.js` — register/login/logout/profile logic
- `models/user.model.js` — Mongoose schema, password hashing, JWT generation, password compare
- `routes/user.routes.js` — Express routes: `/register`, `/login`, `/profile`, `/logout`
- `middlewares/auth.middleware.js` — JWT validation middleware; attaches `req.user`

---

## Environment

Required environment variables (create `.env` in `Backend`):

```
MONGO_URI=your_mongodb_connection_string
JWT_SECRET=your_jwt_secret
PORT=5000
# optional: seconds before an unaccepted ride request expires (default 120)
PENDING_RIDE_TIMEOUT_SEC=120
```

Use a strong, unpredictable value for `JWT_SECRET` in production.

---

## Installation & run (Backend)

1. From the `Backend` directory install deps:

```bash
npm install
```

2. Start the server (development):

```bash
npm start
```

The server listens on `process.env.PORT` (default 5000).

---

## Authentication flow (overview)

1. Registration (`POST /api/register`) — client submits `firstname`, `lastname`, `email`, `password`.
   - Controller validates input, ensures email uniqueness, creates a user.
   - Password is hashed in `user.model` using a `pre('save')` hook with `bcrypt`.
   - Controller returns a signed JWT (via `user.generateAuthToken()`), user summary, and 201 status.

2. Login (`POST /api/login`) — client submits `email` and `password`.
   - Controller loads user with `+password`, compares using `user.comparePassword()`.
   - On success returns JWT and user summary with 200 status.

3. Protecting routes — middleware `auth` reads `Authorization: Bearer <token>` header, verifies JWT, loads user and attaches it to `req.user`.

4. Logout (`POST /api/logout`) — protected route that blacklists the token (stored in `Blacklisttoken.modle.js`) to prevent reuse.

---

## API: Endpoints (examples)

Base path (example): `http://localhost:5000/api`

1) Register user

```
POST /api/register
Content-Type: application/json

{
  "firstname": "John",
  "lastname": "Doe",
  "email": "john.doe@example.com",
  "password": "password123"
}
```

Response (201):

```json
{
  "message": "User registered successfully",
  "token": "<jwt>",
  "user": { "id": "<id>", "firstname": "John", "email": "john.doe@example.com" }
}
```

2) Login

```
POST /api/login
Content-Type: application/json

{
  "email": "john.doe@example.com",
  "password": "password123"
}
```

Response (200):

```json
{
  "message": "Login successful",
  "token": "<jwt>",
  "user": { "id": "<id>", "firstname": "John", "email": "john.doe@example.com" }
}
```

3) Get profile (protected)

```
GET /api/profile
Authorization: Bearer <jwt>
```

Response (200): user object attached by middleware.

4) Logout (protected)

```
POST /api/logout
Authorization: Bearer <jwt>
```

Response (200): confirmation; server stores the token in a blacklist collection.

---

## Implementation notes (developer-focused)

- Password hashing: `user.model.js` uses a `pre('save')` hook to hash `this.password` with `bcrypt.hash(..., 10)` when modified.
- JWT creation: `user.generateAuthToken()` signs `{ _id: this._id }` with `process.env.JWT_SECRET` and `expiresIn: '1d'`.
- Password compare: `user.comparePassword(password)` delegates to `bcrypt.compare` and returns a Promise.
- Token blacklist: `Blacklisttoken.modle.js` stores invalidated tokens — middleware or route handlers should check this to block logged-out tokens.

Common pitfalls seen in this codebase:
- Ensure middleware functions are declared correctly as `async function auth(req, res, next) { ... }` and return/next appropriately.
- When reading `req.headers.authorization`, guard for missing headers before splitting.
- When calling `userModel.findOne(...).select('+password')` ensure the model exports are correct and `select: false` exists on the `password` field.

---

## Error handling & status codes

- 400: Bad request / validation errors (missing fields, invalid input)
- 401: Unauthorized (invalid/missing token)
- 404: Not found (user not found during login)
- 409: Conflict (email already registered)
- 500: Server error (database or unexpected errors)

Controllers should return consistent JSON shapes for easier client handling.

---

## Security recommendations

- Use HTTPS in production.
- Store `JWT_SECRET` in a secrets manager (not in plain `.env` in source control).
- Consider using short-lived access tokens with refresh tokens for better security.
- Rate-limit login endpoints to mitigate brute-force attacks.
- Validate and sanitize inputs.

---

## Testing tips

- Use Postman or curl to exercise endpoints.
- For automated tests, mock `process.env.JWT_SECRET` and use an in-memory MongoDB (e.g., `mongodb-memory-server`) for unit tests.

---

## Ride lifecycle & transaction safety

### Status flow

```
PENDING ──accept──> ACCEPTED ──arrive──> ARRIVED ──start (OTP)──> ONGOING ──end──> COMPLETED
   │                   │                    │
   └───────────────────┴──── cancel ────────┴──> CANCELLED
```

| Endpoint | Who | Allowed from | Moves to |
|---|---|---|---|
| `POST /api/ride/request` | passenger | — | `PENDING` |
| `POST /api/ride/accept` | captain | `PENDING` | `ACCEPTED` |
| `POST /api/ride/arrive` | captain | `ACCEPTED` | `ARRIVED` |
| `POST /api/ride/start` | captain (with OTP) | `ACCEPTED`, `ARRIVED` | `ONGOING` |
| `POST /api/ride/end` | captain | `ONGOING` | `COMPLETED` |
| `POST /api/ride/cancel/:id` | passenger | `PENDING`, `ACCEPTED`, `ARRIVED` | `CANCELLED` |
| `POST /api/ride/cancel-by-request/:requestId` | passenger | `PENDING`, `ACCEPTED`, `ARRIVED` | `CANCELLED` |

### Atomic state transitions

Every status change is a single conditional `findOneAndUpdate`: the filter holds the
allowed "from" statuses (plus ownership, and the OTP for `start`), so checking and
writing happen in one database operation. Concurrent requests can therefore never
leave a ride in an inconsistent state, for example:

- a passenger cancel racing a captain's OTP start can't mark an `ONGOING` ride `CANCELLED`;
- two `/end` calls (double tap or retry) can't both complete the same ride.

When the update matches nothing, the ride is re-read only to choose the right error.

### One active ride per passenger

Rides carry an `isActive` flag (true for `PENDING`/`ACCEPTED`/`ARRIVED`/`ONGOING`),
kept in sync with `status` by model hooks on `save` and `findOneAndUpdate`/`updateOne`/`updateMany`.
A unique partial index `one_active_ride_per_passenger` on `{ passengerId }` where
`isActive: true` lets MongoDB reject a second active ride, even when two `/request`
calls arrive at the same moment. The duplicate-key error is returned as
`409 USER_HAS_ACTIVE_RIDE`.

### One active ride per captain

A second unique partial index, `one_active_ride_per_captain`, on `{ captainId }` where
`isActive: true` and `captainId` is an ObjectId (which skips unassigned `PENDING` rides),
stops a captain from being assigned two rides at once, for example by tapping accept on
two requests at the same moment. `/accept` returns `409` with
`code: "CAPTAIN_HAS_ACTIVE_RIDE"`. The losing ride stays `PENDING` and its Redis lock is
released so another captain can take it. The lock is only released by the request that
holds it.

Note: rides created before these changes have no `isActive` field, so the index doesn't
cover them. The status checks in `/request` and `/accept` still block those passengers and captains.

### Unanswered requests expire

A `PENDING` ride that no captain accepts within `PENDING_RIDE_TIMEOUT_SEC` (default
`120`) is cancelled with `cancelReason: "NO_CAPTAIN_FOUND"`, so it can't block the
passenger forever. Three things enforce this:

- **Sweeper:** `startPendingRideSweeper()` (started in `server.js`) runs every 15 s. Each
  ride is expired with its own conditional update, so it's safe to run on several
  servers and can't conflict with an accept.
- **Lazy expiry:** `/request` and `/active` expire the passenger's own stale request
  first, so they're never blocked waiting for the sweeper.
- **Accept guard:** `/accept` only matches rides newer than the timeout, so a captain
  can't take a request the passenger was just told expired.

On expiry the passenger's room receives `ride:expired` (`{ rideId, message }`), and
`ride:cancelled` is sent so captains drop the request card.

Passenger cancels set `cancelReason: "PASSENGER"`.

### Cancelling a request that's still in flight

The client sends a `clientRequestId` (UUID) with `POST /api/ride/request`. If the user
cancels before the response arrives, the client calls
`POST /api/ride/cancel-by-request/:clientRequestId`. The server records the abort
**before** looking for the ride, and `createRide` checks for it again **after** inserting.
Whichever order the two requests run in, the ride ends up `CANCELLED` and never stays
`PENDING`.

The abort marker currently lives in process memory, so this only holds when both
requests reach the same server instance.

### Idempotent retries

| Request | Already in target state | Response |
|---|---|---|
| accept | assigned to the same captain | 200 `"Ride already assigned to you."` |
| cancel | `CANCELLED` | 200, no event re-broadcast |
| start | `ONGOING` | 200 `"Ride already started"` |
| end | `COMPLETED` | 200 `"Ride already completed"` |

If the same captain sends a second accept while the first is still running, it gets
`409 ACCEPT_IN_PROGRESS`, not the "another captain took it" error.

### Accept: commit first, then side effects

`/accept` runs in two phases. Phase 1 (busy check, Redis lock, conditional update) is
the transaction, and only errors there are reported as failures. Once the ride is
assigned, socket notifications are best-effort: if they fail the error is logged, the
captain still gets `200`, and the passenger sees the ride on the next `/active` poll.
Ride history is derived from the `Ride` collection, so nothing else is written on accept.

### Status codes

- `400` — missing or invalid `rideId` / OTP, or wrong OTP
- `404` — ride not found or not owned by the caller
- `409` — ride is in a status that doesn't allow this transition

---

## Useful commands

```bash
# start server (dev)
npm start

# run linter / tests (if configured)
npm test
```

---

