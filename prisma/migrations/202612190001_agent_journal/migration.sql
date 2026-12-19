BEGIN;
-- AlterEnum
ALTER TYPE "ExecutionStatus" ADD VALUE 'NEEDS_REVIEW';

-- DropForeignKey
ALTER TABLE "ToolCall" DROP CONSTRAINT "ToolCall_agentRunId_fkey";

-- AlterTable
ALTER TABLE "AgentRun" ADD COLUMN     "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "currentStep" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "isAgent" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "leaseId" UUID,
ADD COLUMN     "leaseUntil" TIMESTAMPTZ(3),
ADD COLUMN     "totalInputTokens" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "totalOutputTokens" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "totalToolCalls" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "usageSource" TEXT,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ToolCall" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "completedAt" TIMESTAMPTZ(3),
ADD COLUMN     "executionType" TEXT,
ADD COLUMN     "startedAt" TIMESTAMPTZ(3),
ADD COLUMN     "toolCallId" TEXT;

UPDATE "ToolCall" SET "toolCallId" = 'legacy-' || "id"::text;
ALTER TABLE "ToolCall" ALTER COLUMN "toolCallId" SET NOT NULL;
UPDATE "AgentRun" SET "createdAt" = "startedAt", "updatedAt" = COALESCE("completedAt", "startedAt");

-- CreateTable
CREATE TABLE "ModelCall" (
    "id" UUID NOT NULL,
    "agentRunId" UUID NOT NULL,
    "attempt" INTEGER NOT NULL,
    "step" INTEGER NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "requestId" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "duration" INTEGER,
    "status" "ExecutionStatus" NOT NULL DEFAULT 'RUNNING',
    "error" TEXT,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ModelCall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentSnapshot" (
    "runId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "state" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentSnapshot_pkey" PRIMARY KEY ("runId","version")
);

-- CreateIndex
CREATE UNIQUE INDEX "ModelCall_agentRunId_attempt_key" ON "ModelCall"("agentRunId", "attempt");

-- CreateIndex
CREATE INDEX "AgentRun_userId_isAgent_status_leaseUntil_idx" ON "AgentRun"("userId", "isAgent", "status", "leaseUntil");

-- CreateIndex
CREATE UNIQUE INDEX "ToolCall_agentRunId_toolCallId_key" ON "ToolCall"("agentRunId", "toolCallId");

-- AddForeignKey
ALTER TABLE "ToolCall" ADD CONSTRAINT "ToolCall_agentRunId_fkey" FOREIGN KEY ("agentRunId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModelCall" ADD CONSTRAINT "ModelCall_agentRunId_fkey" FOREIGN KEY ("agentRunId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentSnapshot" ADD CONSTRAINT "AgentSnapshot_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
COMMIT;
