-- E-mail notification preferences owned by the notification component.
CREATE TABLE "NotificationPreference" (
    "userId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailEnabled" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotificationPreference_pkey" PRIMARY KEY ("userId")
);

CREATE UNIQUE INDEX "NotificationPreference_email_key" ON "NotificationPreference"("email");
