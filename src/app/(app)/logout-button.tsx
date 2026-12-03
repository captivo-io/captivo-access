"use client";

import { SignOutButton } from "@/components/sign-out-button";

export function LogoutButton() {
  return (
    <SignOutButton className="nav-logout" title="Log out">
      Logout
    </SignOutButton>
  );
}
