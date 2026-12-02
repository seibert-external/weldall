-- A login provider installed from WELDALL_INSTALL_* keeps its issuer, discovery URL, client and
-- allowed domains: hosts can share one client secret across instances, and an administrator who
-- could repoint discovery would receive it.
ALTER TABLE "LoginProvider" ADD COLUMN "environmentManaged" BOOLEAN NOT NULL DEFAULT false;
