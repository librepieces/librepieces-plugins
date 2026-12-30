import type { PluginDatabase, ProjectMemberRecord, ProjectRoleRecord, Row, SqlValue } from '@librepieces/plugin-sdk/server'
import { rows } from './rows'

function roleStore({ db }: { db: PluginDatabase }) {
    return {
        async listVisible({ platformId }: { platformId: string }): Promise<ProjectRoleView[]> {
            const result = await db.query({
                sql: `SELECT ${ROLE_COLUMNS},
                        (SELECT COUNT(DISTINCT pm."userId") FROM "project_member" pm WHERE pm."projectRoleId" = r."id" AND pm."platformId" = $1) AS "userCount"
                      FROM "project_role" r
                      WHERE ${VISIBLE_ROLE}
                      ORDER BY CASE WHEN r."platformId" IS NULL THEN 0 ELSE 1 END,
                        CASE r."name" WHEN 'Admin' THEN 0 WHEN 'Editor' THEN 1 WHEN 'Viewer' THEN 2 ELSE 3 END,
                        r."created", r."id"`,
                params: [platformId],
            })
            return result.map((row) => ({ ...toRole({ row }), userCount: rows.count({ row, key: 'userCount' }) }))
        },

        async findVisible({ platformId, id, name }: { platformId: string, id?: string, name?: string }): Promise<ProjectRoleRecord | null> {
            const byId = id !== undefined
            const result = await db.query({
                sql: `SELECT ${ROLE_COLUMNS} FROM "project_role" r WHERE ${VISIBLE_ROLE} AND ${byId ? 'r."id" = $2' : 'r."name" = $2'} LIMIT 1`,
                params: [platformId, id ?? name ?? ''],
            })
            const [row] = result
            return row === undefined ? null : toRole({ row })
        },

        async isNameTaken({ platformId, name, exceptId }: { platformId: string, name: string, exceptId: string | null }): Promise<boolean> {
            const result = await db.query({
                sql: `SELECT 1 FROM "project_role" r WHERE ${VISIBLE_ROLE} AND LOWER(r."name") = LOWER($2) AND ($3::varchar IS NULL OR r."id" <> $3) LIMIT 1`,
                params: [platformId, name, exceptId],
            })
            return result.length > 0
        },

        async create({ id, platformId, name, permissions }: { id: string, platformId: string, name: string, permissions: string[] }): Promise<ProjectRoleRecord | null> {
            const result = await db.query({
                sql: `INSERT INTO "project_role" ("id", "created", "updated", "name", "permissions", "platformId", "type")
                      SELECT $1::varchar, now(), now(), $2::varchar, $3::varchar[], $4::varchar, 'CUSTOM'
                      WHERE NOT EXISTS (
                        SELECT 1 FROM "project_role" r WHERE (r."platformId" = $4 OR (r."platformId" IS NULL AND r."type" = 'DEFAULT')) AND LOWER(r."name") = LOWER($2::varchar)
                      )
                      RETURNING ${RETURNED_ROLE_COLUMNS}`,
                params: [id, name, permissions, platformId],
            })
            const [row] = result
            return row === undefined ? null : toRole({ row })
        },

        async update({ id, platformId, name, permissions }: { id: string, platformId: string, name: string | null, permissions: string[] | null }): Promise<ProjectRoleRecord | null> {
            const result = await db.query({
                sql: `UPDATE "project_role" SET
                        "name" = COALESCE($3::varchar, "name"),
                        "permissions" = COALESCE($4::varchar[], "permissions"),
                        "updated" = now()
                      WHERE "id" = $1 AND "platformId" = $2 AND "type" = 'CUSTOM'
                      RETURNING ${RETURNED_ROLE_COLUMNS}`,
                params: [id, platformId, name, permissions],
            })
            const [row] = result
            return row === undefined ? null : toRole({ row })
        },

        async delete({ id, platformId }: { id: string, platformId: string }): Promise<void> {
            await db.transaction(async (tx) => {
                await tx.query({
                    sql: `UPDATE "user_invitation" SET "projectId" = NULL, "projectRoleId" = NULL
                          WHERE "type" = 'PLATFORM' AND "projectRoleId" = $1 AND "platformId" = $2`,
                    params: [id, platformId],
                })
                await tx.query({
                    sql: 'DELETE FROM "project_role" WHERE "id" = $1 AND "platformId" = $2 AND "type" = \'CUSTOM\'',
                    params: [id, platformId],
                })
            })
        },
    }
}

function memberStore({ db }: { db: PluginDatabase }) {
    return {
        async list({ platformId, projectId, projectRoleId, offset, limit }: ListMembersParams): Promise<ProjectMemberView[]> {
            const filters: { sql: string, value: SqlValue }[] = [
                ...(projectId === undefined ? [] : [{ sql: 'pm."projectId"', value: projectId }]),
                ...(projectRoleId === undefined ? [] : [{ sql: 'pm."projectRoleId"', value: projectRoleId }]),
            ]
            const where = filters.map((filter, index) => ` AND ${filter.sql} = $${index + 2}`).join('')
            const limitIndex = filters.length + 2
            const result = await db.query({
                sql: `${MEMBER_SELECT} WHERE pm."platformId" = $1${where}
                      ORDER BY pm."created" ASC, pm."id" ASC
                      LIMIT $${limitIndex} OFFSET $${limitIndex + 1}`,
                params: [platformId, ...filters.map((filter) => filter.value), limit, offset],
            })
            return result.map((row) => toMemberView({ row }))
        },

        async findById({ platformId, id }: { platformId: string, id: string }): Promise<ProjectMemberView | null> {
            const result = await db.query({
                sql: `${MEMBER_SELECT} WHERE pm."platformId" = $1 AND pm."id" = $2`,
                params: [platformId, id],
            })
            const [row] = result
            return row === undefined ? null : toMemberView({ row })
        },

        async setRole({ platformId, id, projectRoleId }: { platformId: string, id: string, projectRoleId: string }): Promise<boolean> {
            const result = await db.query({
                sql: 'UPDATE "project_member" SET "projectRoleId" = $3, "updated" = now() WHERE "platformId" = $1 AND "id" = $2 RETURNING "id"',
                params: [platformId, id, projectRoleId],
            })
            return result.length > 0
        },

        async delete({ platformId, id }: { platformId: string, id: string }): Promise<void> {
            await db.query({
                sql: 'DELETE FROM "project_member" WHERE "platformId" = $1 AND "id" = $2',
                params: [platformId, id],
            })
        },

        async upsert({ id, platformId, projectId, userId, projectRoleId }: UpsertMemberParams): Promise<void> {
            await db.query({
                sql: `INSERT INTO "project_member" ("id", "created", "updated", "platformId", "projectId", "userId", "projectRoleId")
                      VALUES ($1, now(), now(), $2, $3, $4, $5)
                      ON CONFLICT ("projectId", "userId", "platformId") DO UPDATE SET "projectRoleId" = EXCLUDED."projectRoleId", "updated" = now()`,
                params: [id, platformId, projectId, userId, projectRoleId],
            })
        },

        async userIds({ platformId, projectId }: { platformId: string, projectId: string }): Promise<string[]> {
            const result = await db.query({
                sql: 'SELECT "userId" FROM "project_member" WHERE "platformId" = $1 AND "projectId" = $2',
                params: [platformId, projectId],
            })
            return result.map((row) => rows.text({ row, key: 'userId' }))
        },
    }
}

function projectStore({ db }: { db: PluginDatabase }) {
    return {
        async platformIdOf({ projectId }: { projectId: string }): Promise<string | null> {
            const result = await db.query({
                sql: 'SELECT "platformId" FROM "project" WHERE "id" = $1 AND "deleted" IS NULL',
                params: [projectId],
            })
            const [row] = result
            return row === undefined ? null : rows.nullableText({ row, key: 'platformId' })
        },
    }
}

function toRole({ row }: { row: Row }): ProjectRoleRecord {
    return {
        id: rows.text({ row, key: 'id' }),
        name: rows.text({ row, key: 'name' }),
        permissions: rows.texts({ row, key: 'permissions' }),
        platformId: rows.nullableText({ row, key: 'platformId' }),
        type: rows.text({ row, key: 'type' }) === 'CUSTOM' ? 'CUSTOM' : 'DEFAULT',
        created: rows.text({ row, key: 'created' }),
        updated: rows.text({ row, key: 'updated' }),
    }
}

function toMemberView({ row }: { row: Row }): ProjectMemberView {
    return {
        id: rows.text({ row, key: 'id' }),
        created: rows.text({ row, key: 'created' }),
        updated: rows.text({ row, key: 'updated' }),
        platformId: rows.text({ row, key: 'platformId' }),
        userId: rows.text({ row, key: 'userId' }),
        projectId: rows.text({ row, key: 'projectId' }),
        projectRoleId: rows.text({ row, key: 'projectRoleId' }),
        user: {
            id: rows.text({ row, key: 'userId' }),
            email: rows.text({ row, key: 'user_email' }),
            firstName: rows.text({ row, key: 'user_firstName' }),
            lastName: rows.text({ row, key: 'user_lastName' }),
            status: rows.text({ row, key: 'user_status' }),
            externalId: rows.nullableText({ row, key: 'user_externalId' }),
            platformId: rows.nullableText({ row, key: 'user_platformId' }),
            platformRole: rows.text({ row, key: 'user_platformRole' }),
            created: rows.text({ row, key: 'user_created' }),
            updated: rows.text({ row, key: 'user_updated' }),
            lastActiveDate: rows.nullableText({ row, key: 'user_lastActiveDate' }),
            imageUrl: rows.nullableText({ row, key: 'user_imageUrl' }),
        },
        projectRole: {
            id: rows.text({ row, key: 'role_id' }),
            name: rows.text({ row, key: 'role_name' }),
            permissions: rows.texts({ row, key: 'role_permissions' }),
            platformId: rows.nullableText({ row, key: 'role_platformId' }),
            type: rows.text({ row, key: 'role_type' }) === 'CUSTOM' ? 'CUSTOM' : 'DEFAULT',
            created: rows.text({ row, key: 'role_created' }),
            updated: rows.text({ row, key: 'role_updated' }),
        },
        project: {
            id: rows.text({ row, key: 'projectId' }),
            displayName: rows.text({ row, key: 'project_displayName' }),
        },
        isLastProject: rows.flag({ row, key: 'isLastProject' }),
    }
}

function toMemberRecord({ member }: { member: ProjectMemberView }): ProjectMemberRecord {
    const platformRole = member.user.platformRole
    return {
        id: member.id,
        projectId: member.projectId,
        platformId: member.platformId,
        userId: member.userId,
        projectRoleId: member.projectRoleId,
        created: member.created,
        updated: member.updated,
        projectRole: member.projectRole,
        user: {
            id: member.user.id,
            email: member.user.email,
            firstName: member.user.firstName,
            lastName: member.user.lastName,
            externalId: member.user.externalId,
            active: member.user.status === 'ACTIVE',
            platformRole: platformRole === 'ADMIN' || platformRole === 'OPERATOR' ? platformRole : 'MEMBER',
            imageUrl: member.user.imageUrl,
            created: member.user.created,
            updated: member.user.updated,
        },
    }
}

export const store = {
    roles: roleStore,
    members: memberStore,
    projects: projectStore,
    toMemberRecord,
}

const VISIBLE_ROLE = '(r."platformId" = $1 OR (r."platformId" IS NULL AND r."type" = \'DEFAULT\'))'

const ROLE_COLUMNS = 'r."id", r."created", r."updated", r."name", r."permissions", r."platformId", r."type"'

const RETURNED_ROLE_COLUMNS = '"id", "created", "updated", "name", "permissions", "platformId", "type"'

const MEMBER_SELECT = `SELECT pm."id", pm."created", pm."updated", pm."platformId", pm."userId", pm."projectId", pm."projectRoleId",
    r."id" AS "role_id", r."created" AS "role_created", r."updated" AS "role_updated", r."name" AS "role_name",
    r."permissions" AS "role_permissions", r."platformId" AS "role_platformId", r."type" AS "role_type",
    u."status" AS "user_status", u."externalId" AS "user_externalId", u."platformId" AS "user_platformId", u."platformRole" AS "user_platformRole",
    u."created" AS "user_created", u."updated" AS "user_updated", u."lastActiveDate" AS "user_lastActiveDate",
    i."email" AS "user_email", i."firstName" AS "user_firstName", i."lastName" AS "user_lastName", i."imageUrl" AS "user_imageUrl",
    p."displayName" AS "project_displayName",
    (u."platformRole" = 'MEMBER'
        AND NOT EXISTS (
            SELECT 1 FROM "project_member" other JOIN "project" op ON op."id" = other."projectId" AND op."deleted" IS NULL
            WHERE other."userId" = pm."userId" AND other."projectId" <> pm."projectId"
        )
        AND NOT EXISTS (
            SELECT 1 FROM "project" owned
            WHERE owned."ownerId" = pm."userId" AND owned."type" = 'PERSONAL' AND owned."deleted" IS NULL AND owned."id" <> pm."projectId"
        )) AS "isLastProject"
    FROM "project_member" pm
    JOIN "project_role" r ON r."id" = pm."projectRoleId"
    JOIN "user" u ON u."id" = pm."userId"
    JOIN "user_identity" i ON i."id" = u."identityId"
    JOIN "project" p ON p."id" = pm."projectId"`

export type ProjectRoleView = ProjectRoleRecord & { userCount: number }

export type ProjectMemberView = {
    id: string
    created: string
    updated: string
    platformId: string
    userId: string
    projectId: string
    projectRoleId: string
    user: {
        id: string
        email: string
        firstName: string
        lastName: string
        status: string
        externalId: string | null
        platformId: string | null
        platformRole: string
        created: string
        updated: string
        lastActiveDate: string | null
        imageUrl: string | null
    }
    projectRole: ProjectRoleRecord
    project: { id: string, displayName: string }
    isLastProject: boolean
}

type ListMembersParams = {
    platformId: string
    projectId?: string
    projectRoleId?: string
    offset: number
    limit: number
}

type UpsertMemberParams = {
    id: string
    platformId: string
    projectId: string
    userId: string
    projectRoleId: string
}
